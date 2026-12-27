# Jarvis — Hands-Free Voice & Vision AI Assistant

A full-screen, hands-free, voice-first AI assistant web app powered by **Gemini Live**, **Gemini Flash**, **Chrome Web Speech**, **MediaPipe Hand Landmarker**, and **Chrome DevTools Protocol (CDP)**.

## Features
- **Hands-Free Wake Word**: Continuous Chrome `SpeechRecognition` (`en-IN`) with fuzzy/phonetic matching (`"Hi Jarvis"`), short-gap restart watchdog, and 3-second pre-connect PCM audio buffer.
- **Real-Time Gemini Live Voice**: 16 kHz AudioWorklet microphone streaming, 24 kHz scheduled PCM playback, automatic 500 ms echo guard with barge-in, sliding-window context compression, and session resumption.
- **Proactive Screen Watching**: Captures the primary display via helper endpoints, diffs 160×90 grayscale frames, detects calculation/document mistakes with Flash JSON schema output, and shows a Document Picture-in-Picture floating panel.
- **Gmail Voice Workflow**: Opens Gmail in a dedicated Chrome window, drafts emails from spoken addresses (`"dot"` → `.`, `"at"` → `@`), edits drafts in place via CDP, and requires two-step voice confirmation before sending.
- **Voice Website Builder**: Streams single-file responsive landing pages via Gemini Flash into a sandboxed iframe (`sandbox="allow-scripts"`) with voice editing, scrolling, Desktop saving, and `localStorage` recall.
- **Air Touch Hand Control & Form Filling**: Local MediaPipe Hand Landmarker (no runtime CDN) with One Euro filtering, edge scrolling, 1 s dwell clicking, camera landmark preview (`hand_view`), and voice-driven sequential form filling.

## Setup
1. Paste your Gemini API key into `gemini-key.txt` (ignored by Git).
2. Start Jarvis with one command:
   ```bash
   npm run jarvis
   ```
   This installs dependencies if needed, launches Vite on `http://localhost:5173`, opens a dedicated Chrome window (`~/.jarvis-chrome`), auto-grants mic/camera permissions via CDP, and prints the startup readiness checklist.
