
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { GoogleGenAI, LiveServerMessage, Modality } from '@google/genai';
import { Message, ConnectionStatus } from './types';
import { decodeBase64, encodeBase64, decodeAudioData } from './services/audioUtils';
import Visualizer from './components/Visualizer';

const App: React.FC = () => {
  const [status, setStatus] = useState<ConnectionStatus>(ConnectionStatus.DISCONNECTED);
  const [messages, setMessages] = useState<Message[]>([]);
  const [currentInputText, setCurrentInputText] = useState('');
  const [currentOutputText, setCurrentOutputText] = useState('');
  
  // Audio Refs
  const inputAudioContextRef = useRef<AudioContext | null>(null);
  const outputAudioContextRef = useRef<AudioContext | null>(null);
  const inputNodeRef = useRef<GainNode | null>(null);
  const outputNodeRef = useRef<GainNode | null>(null);
  const inputAnalyserRef = useRef<AnalyserNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  
  // Gemini Session Ref
  const sessionPromiseRef = useRef<Promise<any> | null>(null);

  const cleanupSession = useCallback(() => {
    // Stop all active audio sources
    activeSourcesRef.current.forEach(source => {
      try { source.stop(); } catch (e) {}
    });
    activeSourcesRef.current.clear();
    nextStartTimeRef.current = 0;

    // We don't necessarily close audio contexts here to avoid re-initialization lag,
    // but we could suspend them if desired.
  }, []);

  const handleStartSession = async () => {
    if (status !== ConnectionStatus.DISCONNECTED) return;
    
    setStatus(ConnectionStatus.CONNECTING);
    setMessages([]);

    try {
      // 1. Initialize Audio Contexts
      if (!inputAudioContextRef.current) {
        inputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      }
      if (!outputAudioContextRef.current) {
        outputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
      }
      
      const inCtx = inputAudioContextRef.current;
      const outCtx = outputAudioContextRef.current;

      // Resume if suspended (browser policy)
      if (inCtx.state === 'suspended') await inCtx.resume();
      if (outCtx.state === 'suspended') await outCtx.resume();

      inputNodeRef.current = inCtx.createGain();
      outputNodeRef.current = outCtx.createGain();
      outputNodeRef.current.connect(outCtx.destination);

      inputAnalyserRef.current = inCtx.createAnalyser();
      inputAnalyserRef.current.fftSize = 256;

      // 2. Access Microphone
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const micSource = inCtx.createMediaStreamSource(stream);
      micSource.connect(inputAnalyserRef.current);

      // 3. Setup Gemini Live API
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY || '' });
      
      sessionPromiseRef.current = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-12-2025',
        callbacks: {
          onopen: () => {
            setStatus(ConnectionStatus.CONNECTED);
            
            // Start streaming microphone data to Gemini
            const scriptProcessor = inCtx.createScriptProcessor(4096, 1, 1);
            scriptProcessor.onaudioprocess = (e) => {
              const inputData = e.inputBuffer.getChannelData(0);
              
              // Convert to PCM Int16
              const l = inputData.length;
              const int16 = new Int16Array(l);
              for (let i = 0; i < l; i++) {
                int16[i] = inputData[i] * 32768;
              }

              const pcmData = {
                data: encodeBase64(new Uint8Array(int16.buffer)),
                mimeType: 'audio/pcm;rate=16000',
              };

              sessionPromiseRef.current?.then((session) => {
                session.sendRealtimeInput({ media: pcmData });
              });
            };

            micSource.connect(scriptProcessor);
            scriptProcessor.connect(inCtx.destination);
          },
          onmessage: async (message: LiveServerMessage) => {
            // Handle Transcriptions
            if (message.serverContent?.outputTranscription) {
              setCurrentOutputText(prev => prev + message.serverContent!.outputTranscription!.text);
            } else if (message.serverContent?.inputTranscription) {
              setCurrentInputText(prev => prev + message.serverContent!.inputTranscription!.text);
            }

            // Handle Audio Data (Model Turn)
            const audioBase64 = message.serverContent?.modelTurn?.parts[0]?.inlineData?.data;
            if (audioBase64 && outCtx) {
              nextStartTimeRef.current = Math.max(nextStartTimeRef.current, outCtx.currentTime);
              
              const audioBytes = decodeBase64(audioBase64);
              const buffer = await decodeAudioData(audioBytes, outCtx, 24000, 1);
              
              const source = outCtx.createBufferSource();
              source.buffer = buffer;
              source.connect(outputNodeRef.current!);
              
              source.onended = () => {
                activeSourcesRef.current.delete(source);
              };
              
              activeSourcesRef.current.add(source);
              source.start(nextStartTimeRef.current);
              nextStartTimeRef.current += buffer.duration;
            }

            // Handle Interruptions
            if (message.serverContent?.interrupted) {
              activeSourcesRef.current.forEach(s => {
                try { s.stop(); } catch(e) {}
              });
              activeSourcesRef.current.clear();
              nextStartTimeRef.current = 0;
            }

            // Handle Turn Completion (Commit to History)
            if (message.serverContent?.turnComplete) {
              setMessages(prev => [
                ...prev,
                { role: 'user', text: currentInputText, timestamp: Date.now() },
                { role: 'model', text: currentOutputText, timestamp: Date.now() + 1 },
              ]);
              setCurrentInputText('');
              setCurrentOutputText('');
            }
          },
          onerror: (err) => {
            console.error('Gemini Live Error:', err);
            setStatus(ConnectionStatus.ERROR);
          },
          onclose: () => {
            console.log('Gemini Live Closed');
            setStatus(ConnectionStatus.DISCONNECTED);
            cleanupSession();
          },
        },
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            // Using a male voice as requested ('Puck', 'Charon', or 'Fenrir')
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Fenrir' } },
          },
          systemInstruction: 'You are a highly capable, articulate male AI assistant. Your voice is Fenrir. Engage in helpful, natural, and low-latency conversation with the user.',
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
      });

    } catch (err) {
      console.error('Failed to start session:', err);
      setStatus(ConnectionStatus.ERROR);
    }
  };

  const handleStopSession = () => {
    sessionPromiseRef.current?.then(session => {
      session.close();
    });
    setStatus(ConnectionStatus.DISCONNECTED);
    cleanupSession();
  };

  return (
    <div className="flex flex-col h-screen max-w-4xl mx-auto p-4 md:p-8">
      {/* Header */}
      <header className="flex items-center justify-between mb-8">
        <div>
          <h1 className="text-3xl font-bold bg-gradient-to-r from-sky-400 to-indigo-400 bg-clip-text text-transparent">
            Gemini Live
          </h1>
          <p className="text-slate-400 text-sm">Powered by Gemini 2.5 Native Audio</p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`h-3 w-3 rounded-full ${
            status === ConnectionStatus.CONNECTED ? 'bg-green-500 animate-pulse' :
            status === ConnectionStatus.CONNECTING ? 'bg-yellow-500 animate-bounce' :
            status === ConnectionStatus.ERROR ? 'bg-red-500' : 'bg-slate-600'
          }`} />
          <span className="text-sm font-medium uppercase tracking-wider text-slate-300">
            {status}
          </span>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 flex flex-col gap-6 overflow-hidden">
        
        {/* Audio Visualization */}
        <Visualizer 
          isActive={status === ConnectionStatus.CONNECTED} 
          analyser={inputAnalyserRef.current || undefined} 
        />

        {/* Transcript / Chat View */}
        <div className="flex-1 overflow-y-auto bg-slate-800/30 rounded-2xl p-6 border border-slate-700/50 shadow-inner space-y-4 custom-scrollbar">
          {messages.length === 0 && !currentInputText && !currentOutputText && (
            <div className="h-full flex flex-col items-center justify-center text-slate-500 space-y-4">
              <i className="fa-solid fa-microphone-lines text-4xl opacity-20"></i>
              <p className="text-center max-w-xs">
                Start the session to begin a real-time conversation with Gemini using your voice.
              </p>
            </div>
          )}
          
          {messages.map((msg, idx) => (
            <div key={idx} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[80%] p-4 rounded-2xl ${
                msg.role === 'user' 
                  ? 'bg-sky-600 text-white rounded-tr-none' 
                  : 'bg-slate-700 text-slate-100 rounded-tl-none'
              }`}>
                <p className="text-sm leading-relaxed">{msg.text || (msg.role === 'model' ? '...' : '')}</p>
              </div>
            </div>
          ))}

          {/* Real-time streaming transcription */}
          {currentInputText && (
            <div className="flex justify-end">
              <div className="max-w-[80%] p-4 rounded-2xl bg-sky-600/50 text-white/80 rounded-tr-none italic animate-pulse">
                {currentInputText}
              </div>
            </div>
          )}
          {currentOutputText && (
            <div className="flex justify-start">
              <div className="max-w-[80%] p-4 rounded-2xl bg-slate-700/50 text-slate-300 rounded-tl-none italic animate-pulse">
                {currentOutputText}
              </div>
            </div>
          )}
        </div>

        {/* Controls */}
        <div className="flex justify-center p-4">
          {status === ConnectionStatus.DISCONNECTED || status === ConnectionStatus.ERROR ? (
            <button
              onClick={handleStartSession}
              className="flex items-center gap-3 bg-sky-500 hover:bg-sky-400 text-white font-bold py-4 px-10 rounded-full transition-all transform hover:scale-105 shadow-lg shadow-sky-500/25 active:scale-95"
            >
              <i className="fa-solid fa-play"></i>
              Start Conversation
            </button>
          ) : (
            <button
              onClick={handleStopSession}
              className="flex items-center gap-3 bg-red-500 hover:bg-red-400 text-white font-bold py-4 px-10 rounded-full transition-all transform hover:scale-105 shadow-lg shadow-red-500/25 active:scale-95"
            >
              <i className="fa-solid fa-stop"></i>
              End Conversation
            </button>
          )}
        </div>
      </main>

      <footer className="mt-4 text-center text-xs text-slate-600">
        Using <code className="text-sky-400">gemini-2.5-flash-native-audio-preview-12-2025</code> &bull; Voice: <span className="text-indigo-400">Fenrir</span>
      </footer>

      <style>{`
        .custom-scrollbar::-webkit-scrollbar {
          width: 6px;
        }
        .custom-scrollbar::-webkit-scrollbar-track {
          background: transparent;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb {
          background: #334155;
          border-radius: 10px;
        }
      `}</style>
    </div>
  );
};

export default App;
