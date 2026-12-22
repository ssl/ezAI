// The live dictation helper: reads 16 kHz mono Int16 PCM on stdin and writes one JSON object per line: `ready`, `volatile`
// (the words so far of the sentence being spoken), `final` (a finished sentence), `flushed` (after SIGUSR1: everything heard
// so far is final), `end`, or `error`. DictationTranscriber needs macOS 26 and opens no microphone itself.
export const LIVE_SPEECH_SWIFT = String.raw`import AVFoundation
import Foundation
import Speech

let out = FileHandle.standardOutput
let lock = NSLock()
func emit(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
  lock.lock()
  out.write(data)
  out.write(Data("\n".utf8))
  lock.unlock()
}
func fail(_ message: String) -> Never {
  emit(["type": "error", "message": message])
  exit(1)
}

let args = CommandLine.arguments
func arg(_ name: String) -> String? {
  guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
  return args[i + 1]
}

let inputFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!

func transcribe(_ id: String) async throws {
  guard let locale = await DictationTranscriber.supportedLocale(equivalentTo: Locale(identifier: id)) else {
    fail("unsupported locale \(id)")
  }
  let transcriber = DictationTranscriber(
    locale: locale, contentHints: [], transcriptionOptions: [.punctuation],
    reportingOptions: [.volatileResults, .frequentFinalization], attributeOptions: [])
  if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
    emit(["type": "installing"])
    try await request.downloadAndInstall()
  }
  guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber], considering: inputFormat) else {
    fail("no audio format")
  }
  guard let converter = AVAudioConverter(from: inputFormat, to: format) else { fail("no converter") }
  let analyzer = SpeechAnalyzer(modules: [transcriber])
  try await analyzer.prepareToAnalyze(in: format)
  let (stream, cont) = AsyncStream<AnalyzerInput>.makeStream()
  let reader = Task {
    for try await r in transcriber.results {
      emit(["type": r.isFinal ? "final" : "volatile", "text": String(r.text.characters)])
    }
  }
  try await analyzer.start(inputSequence: stream)
  emit(["type": "ready", "locale": locale.identifier(.bcp47)])
  let feeder = Thread {
    let size = 6400
    var buf = [UInt8](repeating: 0, count: size)
    var carry: UInt8? = nil
    while true {
      let n = read(0, &buf, size)
      if n <= 0 { break }
      var bytes = Array(buf[0..<n])
      if let c = carry { bytes.insert(c, at: 0); carry = nil }
      if bytes.count % 2 == 1 { carry = bytes.removeLast() }
      let frames = AVAudioFrameCount(bytes.count / 2)
      if frames == 0 { continue }
      guard let pcm = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: frames) else { break }
      pcm.frameLength = frames
      bytes.withUnsafeBytes { raw in
        memcpy(pcm.int16ChannelData![0], raw.baseAddress!, bytes.count)
      }
      let ratio = format.sampleRate / inputFormat.sampleRate
      guard let conv = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Double(frames) * ratio) + 32) else { break }
      var given = false
      var err: NSError?
      converter.convert(to: conv, error: &err) { _, status in
        if given { status.pointee = .noDataNow; return nil }
        given = true
        status.pointee = .haveData
        return pcm
      }
      if err != nil { break }
      cont.yield(AnalyzerInput(buffer: conv))
    }
    cont.finish()
  }
  feeder.start()
  signal(SIGUSR1, SIG_IGN)
  let flush = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
  flush.setEventHandler {
    Task {
      try? await analyzer.finalize(through: nil)
      emit(["type": "flushed"])
    }
  }
  flush.resume()
  try await analyzer.finalizeAndFinishThroughEndOfInput()
  try await reader.value
  emit(["type": "end"])
}

Task {
  do {
    try await transcribe(arg("--locale") ?? "en-US")
    exit(0)
  } catch {
    fail(error.localizedDescription)
  }
}
dispatchMain()
`;
