// jarvis-ears — JARVIS's ambient-listening helper for macOS.
//
// AVAudioEngine microphone tap → SFSpeechRecognizer (on-device when supported),
// restarted every 55 s (Apple's continuous-session ceiling is ~60 s). Emits one
// JSON object per line on stdout; reads one JSON command per line on stdin.
//
//   out: {"type":"hello","version":1,"pid":123}
//        {"type":"status","mic":"granted|denied|restricted|undetermined","speech":"…","onDevice":true,"locale":"en-US"}
//        {"type":"ready"}                       recognising
//        {"type":"partial","text":"jarvis what time"}   cumulative for the current session
//        {"type":"final","text":"jarvis what time is it"}
//        {"type":"session","event":"restart","reason":"timer|final|error"}
//        {"type":"level","rms":0.0123}          every --level-ms (default 100)
//        {"type":"paused"} / {"type":"resumed"}
//        {"type":"error","code":"permission|engine|recognizer","message":"…"}
//        {"type":"bye","reason":"seconds|quit|stdin|signal"}
//   in:  {"cmd":"pause"}   stop feeding audio to the recogniser (levels continue)
//        {"cmd":"resume"}
//        {"cmd":"restart"} start a fresh recognition session now
//        {"cmd":"quit"}
//
//   flags: --probe            print status and exit (no mic opened)
//          --seconds N        exit after N seconds (tests / live check)
//          --locale en-US     recogniser locale (default: en-US)
//          --no-on-device     allow server-side recognition
//          --level-ms N       level sample interval (default 100)
//
// Built by apps/daemon/src/presence/ears.ts on first use:
//   swiftc -O -o <dataDir>/bin/jarvis-ears jarvis-ears.swift \
//     -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist
// The embedded Info.plist carries the NSMicrophone/NSSpeechRecognition usage
// descriptions a bare command-line tool otherwise lacks (TCC would kill it).

import AVFoundation
import Foundation
import Speech

// MARK: - output

let outQueue = DispatchQueue(label: "jarvis.ears.out")
let stdout = FileHandle.standardOutput

func emit(_ obj: [String: Any]) {
    outQueue.sync {
        guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
        stdout.write(data)
        stdout.write("\n".data(using: .utf8)!)
    }
}

func emitError(_ code: String, _ message: String) {
    emit(["type": "error", "code": code, "message": message])
}

// MARK: - args

struct Args {
    var probe = false
    var seconds: Double? = nil
    var locale = "en-US"
    var onDevice = true
    var levelMs = 100
}

func parseArgs() -> Args {
    var a = Args()
    var it = CommandLine.arguments.dropFirst().makeIterator()
    while let arg = it.next() {
        switch arg {
        case "--probe": a.probe = true
        case "--seconds": if let v = it.next(), let d = Double(v) { a.seconds = d }
        case "--locale": if let v = it.next() { a.locale = v }
        case "--no-on-device": a.onDevice = false
        case "--level-ms": if let v = it.next(), let n = Int(v) { a.levelMs = max(20, n) }
        default: break
        }
    }
    return a
}

let args = parseArgs()

// MARK: - permissions

func micState() -> String {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "undetermined"
    @unknown default: return "unknown"
    }
}

func speechState() -> String {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "undetermined"
    @unknown default: return "unknown"
    }
}

func makeRecognizer() -> SFSpeechRecognizer? {
    return SFSpeechRecognizer(locale: Locale(identifier: args.locale)) ?? SFSpeechRecognizer()
}

func statusObject(recognizer: SFSpeechRecognizer?) -> [String: Any] {
    var o: [String: Any] = [
        "type": "status",
        "mic": micState(),
        "speech": speechState(),
        "locale": args.locale,
        "recognizerAvailable": recognizer?.isAvailable ?? false,
    ]
    if let r = recognizer {
        o["onDevice"] = r.supportsOnDeviceRecognition
    } else {
        o["onDevice"] = NSNull()
    }
    return o
}

emit(["type": "hello", "version": 1, "pid": Int(ProcessInfo.processInfo.processIdentifier)])

if args.probe {
    emit(statusObject(recognizer: makeRecognizer()))
    exit(0)
}

// MARK: - ears

final class Ears {
    let engine = AVAudioEngine()
    let recognizer: SFSpeechRecognizer?
    var request: SFSpeechAudioBufferRecognitionRequest?
    var task: SFSpeechRecognitionTask?
    var sessionTimer: DispatchSourceTimer?
    var levelTimer: DispatchSourceTimer?
    let lock = NSLock()
    var paused = false
    var lastRms: Float = 0
    var lastText = ""
    var restarting = false
    var running = false
    var sessionId = 0

    init() {
        recognizer = makeRecognizer()
    }

    func start() -> Bool {
        guard let recognizer = recognizer else {
            emitError("recognizer", "SFSpeechRecognizer unavailable for locale \(args.locale)")
            return false
        }
        if !recognizer.isAvailable {
            emitError("recognizer", "speech recogniser not available (offline without on-device support?)")
        }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        if format.sampleRate == 0 || format.channelCount == 0 {
            emitError("engine", "no microphone input device")
            return false
        }
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, _ in
            guard let self = self else { return }
            self.onBuffer(buffer)
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            emitError("engine", "AVAudioEngine failed to start: \(error.localizedDescription)")
            return false
        }
        running = true
        startSession(reason: "start")
        let lt = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
        lt.schedule(deadline: .now() + .milliseconds(args.levelMs), repeating: .milliseconds(args.levelMs))
        lt.setEventHandler { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            let rms = self.lastRms
            self.lock.unlock()
            emit(["type": "level", "rms": Double(rms)])
        }
        lt.resume()
        levelTimer = lt
        emit(["type": "ready"])
        return true
    }

    func onBuffer(_ buffer: AVAudioPCMBuffer) {
        // RMS for the barge-in / level meter (always, even while paused).
        if let ch = buffer.floatChannelData?[0] {
            let n = Int(buffer.frameLength)
            if n > 0 {
                var acc: Float = 0
                var i = 0
                while i < n {
                    let v = ch[i]
                    acc += v * v
                    i += 1
                }
                let rms = (acc / Float(n)).squareRoot()
                lock.lock()
                lastRms = rms
                lock.unlock()
            }
        }
        lock.lock()
        let p = paused
        let req = request
        lock.unlock()
        if !p, let req = req {
            req.append(buffer)
        }
    }

    func startSession(reason: String) {
        guard let recognizer = recognizer else { return }
        lock.lock()
        sessionId += 1
        let mySession = sessionId
        let old = task
        let oldReq = request
        task = nil
        request = nil
        lock.unlock()
        oldReq?.endAudio()
        old?.cancel()

        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        req.taskHint = .dictation
        if #available(macOS 13.0, *) {
            req.addsPunctuation = false
        }
        if args.onDevice && recognizer.supportsOnDeviceRecognition {
            req.requiresOnDeviceRecognition = true
        }
        lock.lock()
        request = req
        lastText = ""
        lock.unlock()
        emit(["type": "session", "event": reason == "start" ? "start" : "restart", "reason": reason, "onDevice": req.requiresOnDeviceRecognition])

        let t = recognizer.recognitionTask(with: req) { [weak self] result, error in
            guard let self = self else { return }
            self.lock.lock()
            let current = self.sessionId == mySession
            self.lock.unlock()
            if !current { return } // a stale session's trailing callback
            if let result = result {
                let text = result.bestTranscription.formattedString
                self.lock.lock()
                let changed = text != self.lastText
                self.lastText = text
                self.lock.unlock()
                if result.isFinal {
                    emit(["type": "final", "text": text])
                    self.scheduleRestart(reason: "final", delayMs: 50)
                    return
                }
                if changed { emit(["type": "partial", "text": text]) }
            }
            if let error = error {
                let ns = error as NSError
                // 1110 = "No speech detected" (normal in silence); 203 = retry; 216 = cancelled by us.
                let benign = ns.code == 1110 || ns.code == 203 || ns.code == 216 || ns.code == 301
                if !benign {
                    emitError("recognizer", "\(ns.domain) \(ns.code): \(ns.localizedDescription)")
                }
                self.scheduleRestart(reason: benign ? "idle" : "error", delayMs: benign ? 150 : 1000)
            }
        }
        lock.lock()
        task = t
        lock.unlock()

        // Hard restart before Apple's ~60 s continuous-session limit.
        sessionTimer?.cancel()
        let st = DispatchSource.makeTimerSource(queue: DispatchQueue.main)
        st.schedule(deadline: .now() + .seconds(55))
        st.setEventHandler { [weak self] in
            self?.startSession(reason: "timer")
        }
        st.resume()
        sessionTimer = st
    }

    func scheduleRestart(reason: String, delayMs: Int) {
        lock.lock()
        if restarting { lock.unlock(); return }
        restarting = true
        lock.unlock()
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delayMs)) { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            self.restarting = false
            let run = self.running
            self.lock.unlock()
            if run { self.startSession(reason: reason) }
        }
    }

    func setPaused(_ v: Bool) {
        lock.lock()
        let changed = paused != v
        paused = v
        lock.unlock()
        if changed {
            emit(["type": v ? "paused" : "resumed"])
            // A fresh session after a pause: JARVIS's own voice must not linger in the hypothesis.
            if !v { startSession(reason: "resume") }
        }
    }

    func stop() {
        lock.lock()
        running = false
        lock.unlock()
        sessionTimer?.cancel()
        levelTimer?.cancel()
        request?.endAudio()
        task?.cancel()
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

// MARK: - permissions flow → run

func finish(_ reason: String, code: Int32) -> Never {
    emit(["type": "bye", "reason": reason])
    exit(code)
}

let ears = Ears()

func requestPermissions(_ done: @escaping (Bool) -> Void) {
    AVCaptureDevice.requestAccess(for: .audio) { micOk in
        SFSpeechRecognizer.requestAuthorization { st in
            DispatchQueue.main.async {
                done(micOk && st == .authorized)
            }
        }
    }
}

requestPermissions { ok in
    emit(statusObject(recognizer: ears.recognizer))
    if !ok {
        let mic = micState()
        let sp = speechState()
        var msg = "permissions missing:"
        if mic != "granted" { msg += " Microphone (\(mic))" }
        if sp != "granted" { msg += " Speech Recognition (\(sp))" }
        emitError("permission", msg)
        finish("permission", code: 2)
    }
    if !ears.start() {
        finish("engine", code: 3)
    }
    if let s = args.seconds {
        DispatchQueue.main.asyncAfter(deadline: .now() + s) {
            ears.stop()
            finish("seconds", code: 0)
        }
    }
}

// stdin commands (and parent death: EOF → exit).
let stdinThread = Thread {
    while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let cmd = obj["cmd"] as? String else { continue }
        DispatchQueue.main.async {
            switch cmd {
            case "pause": ears.setPaused(true)
            case "resume": ears.setPaused(false)
            case "restart": ears.startSession(reason: "command")
            case "quit":
                ears.stop()
                finish("quit", code: 0)
            default: break
            }
        }
    }
    DispatchQueue.main.async {
        ears.stop()
        finish("stdin", code: 0)
    }
}
stdinThread.start()

for sig in [SIGINT, SIGTERM, SIGHUP] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: DispatchQueue.main)
    src.setEventHandler {
        ears.stop()
        finish("signal", code: 0)
    }
    src.resume()
    // Keep the source alive for the process lifetime.
    _ = Unmanaged.passRetained(src)
}

RunLoop.main.run()
