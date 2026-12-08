// headless-voice-host: Bun replacements for the Electron utilityProcess spawns of
// src/main/voice-transcription-host-process.ts and voice-speech-host-process.ts.
//
// Both repository entries (voice-transcription-host.ts, voice-speech-host.ts) already
// carry a plain-Node fallback: when there is no Electron parentPort they speak over
// process.send/process.on("message") (voice-transcription-host.ts:586-590,
// voice-speech-host.ts:223-226). child_process.fork under Bun provides that IPC, with
// one load-bearing difference from Electron's utilityProcess.postMessage: the default
// JSON serialization turns a Uint8Array `pcm` into a plain object, and the entries'
// request guards (`value.pcm instanceof Uint8Array`) would silently drop every
// request. fork(..., { serialization: "advanced" }) uses V8 structured serialization,
// which preserves Uint8Array in both directions — verified against both real entries
// (speech-check round-trip, and a transcription request against a missing addon
// answering the structured { error: "runtime-unavailable" } instead of hanging).
//
// The local engines still need the sherpa-onnx native addon under
// resourcesRoot/runtime, which this tree does not ship: without it the services
// answer their honest runtime-unavailable/model-unavailable errors. The cloud paths
// (Groq batch transcription, ElevenLabs streaming) run in the main process and never
// touch this child.

import { fork } from "node:child_process";
import { join } from "node:path";
import { isGroqVoiceModelId, isLocalVoiceModelId } from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { Effect } from "effect";
import type { TeamApiVoiceTranscription } from "../../../src/main/team-api/dependencies";
import { VoiceOperationError } from "../../../src/main/voice-model-service";
import type { VoiceSpeechHostProcess, VoiceSpeechResponse } from "../../../src/main/voice-speech-protocol";
import type {
  VoiceTranscriptionHostProcess,
  VoiceTranscriptionResponse,
} from "../../../src/main/voice-transcription-protocol";
import type { VoiceTranscriptionService } from "../../../src/main/voice-transcription-service";

function forkVoiceEntry(entry: string) {
  const child = fork(entry, [], { silent: true, serialization: "advanced" });
  // Drain both pipes: a child that writes diagnostics must never block on a full
  // pipe nobody reads. The entries answer over IPC, not stdio.
  child.stdout?.on("data", () => undefined);
  child.stderr?.on("data", () => undefined);
  return child;
}

function onChildExit(child: ReturnType<typeof forkVoiceEntry>, listener: () => void): void {
  let fired = false;
  const fire = () => {
    if (fired) return;
    fired = true;
    listener();
  };
  child.once("exit", fire);
  // A spawn failure reports "error" (and may never emit "exit"); settling the
  // pending request through the exit path keeps the service from hanging.
  child.once("error", fire);
}

export function spawnVoiceTranscriptionHostBun(): VoiceTranscriptionHostProcess {
  const entry = join(import.meta.dir, "..", "..", "..", "src", "main", "voice-transcription-host.ts");
  const child = forkVoiceEntry(entry);
  return {
    send: (request) => {
      try {
        child.send(request);
      } catch {
        // The child is gone; its exit listener settles the pending request.
      }
    },
    onResponse: (listener: (response: VoiceTranscriptionResponse) => void) => {
      child.on("message", (message: VoiceTranscriptionResponse) => listener(message));
    },
    onExit: (listener) => onChildExit(child, listener),
    kill: () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    },
  };
}

// Speech (TTS) has the same fork-IPC shape and is proven against the real entry by
// voice-check. It is deliberately NOT instantiated by main.ts yet: no team-API route
// consumes VoiceSpeechService (the capability list has no speech/TTS route at all;
// the native consumer is the desktop renderer's IPC handlers, which a headless host
// does not serve). Wiring a service nothing calls would announce nothing and only
// pretend progress; this adapter is ready for the slice that adds a consumer.
export function spawnVoiceSpeechHostBun(): VoiceSpeechHostProcess {
  const entry = join(import.meta.dir, "..", "..", "..", "src", "main", "voice-speech-host.ts");
  const child = forkVoiceEntry(entry);
  return {
    send: (request) => {
      try {
        child.send(request);
      } catch {
        // The child is gone; its exit listener settles the pending request.
      }
    },
    onResponse: (listener: (response: VoiceSpeechResponse) => void) => {
      child.on("message", (message: VoiceSpeechResponse) => listener(message));
    },
    onExit: (listener) => onChildExit(child, listener),
    kill: () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    },
  };
}

// The team-API transcription handle, mirroring the native wiring
// (application-services.ts:3781-3803) minus its first branch: the native host tries
// the user-configured voice-server remote dictation (voiceServer.dictates()) before
// the local/cloud service; the headless host wires no voice-server preferences or
// keys, so dictation always lands here. The rest is the native contract verbatim:
// a ready local/Groq model transcribes; a missing local model kicks off its download
// in the background and refuses as "preparing"; anything else refuses as "not set
// up". The route maps these fixed source texts to an honest 409 — never a bare 500.
export function voiceTranscriptionForTeamApi(voice: VoiceTranscriptionService): TeamApiVoiceTranscription {
  return {
    transcribe: (audio) =>
      voice.getModelStatus().pipe(
        Effect.flatMap((status) => {
          if (status.phase === "ready" && (isLocalVoiceModelId(status.modelId) || isGroqVoiceModelId(status.modelId)))
            return voice.transcribe(audio);
          const local = isLocalVoiceModelId(status.modelId);
          const download =
            local && (status.phase === "missing" || (status.phase === "error" && voice.hasLocalRuntime()));
          const preparing = download || (local && status.phase === "downloading");
          const refusal = Effect.fail(
            new VoiceOperationError({
              cause: new Error(sourceText(preparing ? "error.voice.host.preparing" : "error.voice.host.notSetUp")),
            }),
          );
          return download
            ? Effect.forkDetach(Effect.ignore(voice.prepareModel())).pipe(Effect.andThen(refusal))
            : refusal;
        }),
      ),
  };
}
