

import React, { useState, useRef, useCallback, useEffect } from 'react';
// FIX: Import decode and decodeAudioData to handle audio output
import { GoogleGenAI, LiveSession, Modality, Blob, LiveServerMessage } from "@google/genai";
import { MicIcon, StopCircleIcon } from './components/Icons';
import { createBlob, decode, decodeAudioData } from './utils/audio';

type TranscriptionEntry = {
  text: string;
  timestamp: Date;
};

const App: React.FC = () => {
  const [isRecording, setIsRecording] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [statusMessage, setStatusMessage] = useState('Click the button to start transcribing');
  const [transcriptionHistory, setTranscriptionHistory] = useState<TranscriptionEntry[]>([]);
  const [currentTranscription, setCurrentTranscription] = useState('');

  const sessionRef = useRef<LiveSession | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const mediaStreamSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const microphoneStreamRef = useRef<MediaStream | null>(null);

  // FIX: Add refs for audio output as per Gemini API guidelines
  const outputAudioContextRef = useRef<AudioContext | null>(null);
  const outputNodeRef = useRef<GainNode | null>(null);
  const nextStartTimeRef = useRef(0);
  const sourcesRef = useRef(new Set<AudioBufferSourceNode>());

  const currentTranscriptionRef = useRef('');

  const stopRecording = useCallback(() => {
    if (sessionRef.current) {
      sessionRef.current.close();
      sessionRef.current = null;
    }
    if (microphoneStreamRef.current) {
      microphoneStreamRef.current.getTracks().forEach(track => track.stop());
      microphoneStreamRef.current = null;
    }
    if (scriptProcessorRef.current) {
      scriptProcessorRef.current.disconnect();
      scriptProcessorRef.current = null;
    }
    if (mediaStreamSourceRef.current) {
      mediaStreamSourceRef.current.disconnect();
      mediaStreamSourceRef.current = null;
    }
    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      audioContextRef.current.close();
    }
    // FIX: Add cleanup for output audio resources
    if (outputAudioContextRef.current && outputAudioContextRef.current.state !== 'closed') {
      outputAudioContextRef.current.close();
    }
    for (const source of sourcesRef.current.values()) {
        source.stop();
    }
    sourcesRef.current.clear();
    nextStartTimeRef.current = 0;
    
    setIsRecording(false);
    setIsConnecting(false);
    setStatusMessage('Click the button to start transcribing');
  }, []);
  
  const startRecording = useCallback(async () => {
    setIsConnecting(true);
    setStatusMessage('Connecting to Gemini...');

    currentTranscriptionRef.current = '';
    setCurrentTranscription('');
    
    try {
      if (!process.env.API_KEY) {
        throw new Error("API_KEY environment variable not set");
      }
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      microphoneStreamRef.current = stream;

      // FIX: Initialize output audio context to handle audio responses from the model.
      // Cast window to any to access vendor-prefixed webkitAudioContext.
      outputAudioContextRef.current = new ((window as any).AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
      outputNodeRef.current = outputAudioContextRef.current.createGain();
      outputNodeRef.current.connect(outputAudioContextRef.current.destination);


      const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-09-2025',
        callbacks: {
          onopen: () => {
            setIsConnecting(false);
            setIsRecording(true);
            setStatusMessage('Listening... Speak into your microphone.');

            // FIX: Cast window to any to access webkitAudioContext to fix TypeScript error.
            audioContextRef.current = new ((window as any).AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
            mediaStreamSourceRef.current = audioContextRef.current.createMediaStreamSource(stream);
            scriptProcessorRef.current = audioContextRef.current.createScriptProcessor(4096, 1, 1);
            
            scriptProcessorRef.current.onaudioprocess = (audioProcessingEvent) => {
              const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);
              const pcmBlob: Blob = createBlob(inputData);
              sessionPromise.then((session) => {
                session.sendRealtimeInput({ media: pcmBlob });
              });
            };
            
            mediaStreamSourceRef.current.connect(scriptProcessorRef.current);
            scriptProcessorRef.current.connect(audioContextRef.current.destination);
          },
          onmessage: async (message: LiveServerMessage) => {
            if (message.serverContent?.inputTranscription) {
              const text = message.serverContent.inputTranscription.text;
              currentTranscriptionRef.current += text;
              setCurrentTranscription(currentTranscriptionRef.current);
            }
            if (message.serverContent?.turnComplete && currentTranscriptionRef.current.trim()) {
                const fullText = currentTranscriptionRef.current.trim();
                setTranscriptionHistory(prev => [...prev, { text: fullText, timestamp: new Date() }]);
                currentTranscriptionRef.current = '';
                setCurrentTranscription('');
            }

            // FIX: Handle audio output from the model as per Gemini API guidelines.
            const base64EncodedAudioString =
              message.serverContent?.modelTurn?.parts[0]?.inlineData?.data;
            if (base64EncodedAudioString && outputAudioContextRef.current && outputNodeRef.current) {
                const outputAudioContext = outputAudioContextRef.current;
                
                nextStartTimeRef.current = Math.max(
                    nextStartTimeRef.current,
                    outputAudioContext.currentTime,
                );
                
                const audioBuffer = await decodeAudioData(
                    decode(base64EncodedAudioString),
                    outputAudioContext,
                    24000,
                    1,
                );
                const source = outputAudioContext.createBufferSource();
                source.buffer = audioBuffer;
                source.connect(outputNodeRef.current);
                source.addEventListener('ended', () => {
                    sourcesRef.current.delete(source);
                });

                source.start(nextStartTimeRef.current);
                nextStartTimeRef.current = nextStartTimeRef.current + audioBuffer.duration;
                sourcesRef.current.add(source);
            }

            const interrupted = message.serverContent?.interrupted;
            if (interrupted) {
                for (const source of sourcesRef.current.values()) {
                    source.stop();
                    sourcesRef.current.delete(source);
                }
                nextStartTimeRef.current = 0;
            }
          },
          onerror: (e: ErrorEvent) => {
            console.error('Gemini session error:', e);
            setStatusMessage(`Error: ${e.message}. Please try again.`);
            stopRecording();
          },
          onclose: () => {
            // This is called when the session is closed, either by us or the server.
            // No need to call stopRecording() here as it might create a loop if stopRecording() itself closes the session.
            console.log('Gemini session closed.');
          },
        },
        config: {
          inputAudioTranscription: {},
          responseModalities: [Modality.AUDIO], // Required for Live API, even if we only use transcription
          systemInstruction: 'You are a highly accurate and fast transcriber.'
        },
      });

      sessionRef.current = await sessionPromise;
    } catch (error) {
      console.error("Failed to start recording:", error);
      let errorMessage = "An unknown error occurred.";
      if (error instanceof Error) {
        if (error.name === 'NotAllowedError') {
          errorMessage = 'Microphone permission denied. Please allow microphone access in your browser settings.';
        } else {
          errorMessage = error.message;
        }
      }
      setStatusMessage(`Error: ${errorMessage}`);
      stopRecording();
    }
  }, [stopRecording]);

  const handleToggleRecording = () => {
    if (isRecording || isConnecting) {
      stopRecording();
    } else {
      startRecording();
    }
  };

  useEffect(() => {
    // Cleanup on component unmount
    return () => {
      stopRecording();
    };
  }, [stopRecording]);

  return (
    <div className="min-h-screen bg-gray-900 text-gray-200 flex flex-col items-center justify-center p-4 font-sans">
      <div className="w-full max-w-3xl flex flex-col h-[90vh]">
        <header className="text-center mb-6">
          <h1 className="text-4xl font-bold text-transparent bg-clip-text bg-gradient-to-r from-purple-400 to-cyan-400">
            Real-time Audio Transcriber
          </h1>
          <p className="text-gray-400 mt-2">{statusMessage}</p>
        </header>

        <main className="flex-grow bg-gray-800/50 rounded-lg shadow-2xl p-6 overflow-y-auto mb-6 border border-gray-700">
          {transcriptionHistory.length === 0 && currentTranscription.length === 0 && (
            <div className="flex items-center justify-center h-full text-gray-500">
              Your transcribed text will appear here...
            </div>
          )}
          {transcriptionHistory.map((entry, index) => (
            <div key={index} className="mb-4 pb-4 border-b border-gray-700 last:border-b-0 last:mb-0 last:pb-0">
                <p className="text-gray-200">{entry.text}</p>
                <p className="text-xs text-gray-500 text-right mt-1">{entry.timestamp.toLocaleTimeString()}</p>
            </div>
          ))}
          {currentTranscription && (
            <div className="flex items-center">
              <p className="text-cyan-300">{currentTranscription}</p>
              <span className="ml-1 w-2 h-5 bg-cyan-300 animate-pulse"></span>
            </div>
          )}
        </main>
        
        <footer className="flex justify-center items-center">
          <button
            onClick={handleToggleRecording}
            disabled={isConnecting}
            className={`
              flex items-center justify-center w-20 h-20 rounded-full transition-all duration-300 ease-in-out 
              focus:outline-none focus:ring-4 focus:ring-opacity-50
              ${isRecording ? 'bg-red-500 hover:bg-red-600 focus:ring-red-400' : 'bg-cyan-500 hover:bg-cyan-600 focus:ring-cyan-400'}
              ${isConnecting ? 'bg-gray-600 cursor-not-allowed animate-pulse' : ''}
            `}
          >
            {isRecording ? <StopCircleIcon /> : <MicIcon />}
          </button>
        </footer>
      </div>
    </div>
  );
};

export default App;