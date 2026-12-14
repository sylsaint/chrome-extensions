// 网页动画 → MP4 的 macOS 原生编码器（无需 ffmpeg）
//
// 编译：swiftc -O encoder.swift -o encoder
//
// 用法：
//   ./encoder encode <framesDir> <out.mp4> <fps> <w> <h> [audio.wav]
//   ./encoder probe  <file.mp4> <seconds...>
//
// 注意：CGBitmapContext 的内存首行即图像顶部，与 CVPixelBuffer 一致，
//       往 pixel buffer 里画时不要再加 translate/scale 翻转，否则成片上下颠倒。

import Foundation
import AVFoundation
import CoreGraphics
import ImageIO
import CoreVideo

func die(_ m: String) -> Never {
    FileHandle.standardError.write((m + "\n").data(using: .utf8)!)
    exit(1)
}

let argv = CommandLine.arguments
guard argv.count >= 2 else { die("usage: encoder <encode|probe> ...") }
let mode = argv[1]

// ───────────────────────────── encode ─────────────────────────────
if mode == "encode" {
    guard argv.count >= 7 else { die("usage: encoder encode <framesDir> <out.mp4> <fps> <w> <h> [audio.wav]") }
    let dir = argv[2], outPath = argv[3]
    let fps = Int32(argv[4])!, outW = Int(argv[5])!, outH = Int(argv[6])!

    let files = (try! FileManager.default.contentsOfDirectory(atPath: dir))
        .filter { $0.hasSuffix(".png") || $0.hasSuffix(".jpg") }
        .sorted()
    guard !files.isEmpty else { die("no frames in \(dir)") }
    print("frames: \(files.count)  ->  \(outW)x\(outH) @ \(fps)fps")

    let url = URL(fileURLWithPath: outPath)
    try? FileManager.default.removeItem(at: url)
    let writer = try! AVAssetWriter(outputURL: url, fileType: .mp4)
    let settings: [String: Any] = [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: outW,
        AVVideoHeightKey: outH,
        AVVideoCompressionPropertiesKey: [
            AVVideoAverageBitRateKey: 10_000_000,        // 大面积平涂够用；噪点重的素材要更高
            AVVideoMaxKeyFrameIntervalKey: fps * 2,
            AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            AVVideoAllowFrameReorderingKey: true
        ]
    ]
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    input.expectsMediaDataInRealTime = false
    let attrs: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA),
        kCVPixelBufferWidthKey as String: outW,
        kCVPixelBufferHeightKey as String: outH,
        kCVPixelBufferCGImageCompatibilityKey as String: true,
        kCVPixelBufferCGBitmapContextCompatibilityKey as String: true
    ]
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: attrs)
    guard writer.canAdd(input) else { die("cannot add video input") }
    writer.add(input)

    // 可选音轨：AVAssetReader 读 PCM，同一 writer 编 AAC
    var audioInput: AVAssetWriterInput?
    let audioDone = DispatchSemaphore(value: 0)
    if argv.count >= 8 {
        let wavURL = URL(fileURLWithPath: argv[7])
        let aIn = AVAssetWriterInput(mediaType: .audio, outputSettings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 44100,
            AVNumberOfChannelsKey: 2,
            AVEncoderBitRateKey: 160_000
        ])
        aIn.expectsMediaDataInRealTime = false
        guard writer.canAdd(aIn) else { die("cannot add audio input") }
        writer.add(aIn)
        audioInput = aIn

        let rAsset = AVURLAsset(url: wavURL)
        guard let rTrack = rAsset.tracks(withMediaType: .audio).first else { die("wav has no audio track") }
        let reader = try! AVAssetReader(asset: rAsset)
        let rOut = AVAssetReaderTrackOutput(track: rTrack, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
            AVSampleRateKey: 44100,
            AVNumberOfChannelsKey: 2
        ])
        reader.add(rOut)
        reader.startReading()
        DispatchQueue.global(qos: .userInitiated).async {
            while let sb = rOut.copyNextSampleBuffer() {
                while !aIn.isReadyForMoreMediaData { usleep(1500) }
                aIn.append(sb)
            }
            aIn.markAsFinished()
            audioDone.signal()
        }
        print("audio: \(argv[7])")
    }

    guard writer.startWriting() else { die("startWriting failed: \(String(describing: writer.error))") }
    writer.startSession(atSourceTime: .zero)

    let cs = CGColorSpaceCreateDeviceRGB()
    let t0 = Date()
    var n = 0

    for f in files {
        let path = (dir as NSString).appendingPathComponent(f)
        guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
              let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { die("cannot read \(path)") }

        while !input.isReadyForMoreMediaData { usleep(2000) }
        guard let pool = adaptor.pixelBufferPool else { die("no pixel buffer pool") }
        var pb: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pb) == kCVReturnSuccess, let buffer = pb else {
            die("cannot create pixel buffer")
        }
        CVPixelBufferLockBaseAddress(buffer, [])
        let base = CVPixelBufferGetBaseAddress(buffer)!
        let bpr = CVPixelBufferGetBytesPerRow(buffer)
        if let ctx = CGContext(data: base, width: outW, height: outH, bitsPerComponent: 8,
                               bytesPerRow: bpr, space: cs,
                               bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue |
                                          CGBitmapInfo.byteOrder32Little.rawValue) {
            ctx.interpolationQuality = .high
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: outW, height: outH))
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])

        let pts = CMTime(value: Int64(n), timescale: fps)
        if !adaptor.append(buffer, withPresentationTime: pts) {
            die("append failed at frame \(n): \(String(describing: writer.error))")
        }
        n += 1
        if n % 96 == 0 {
            let el = Date().timeIntervalSince(t0)
            print(String(format: "  %d/%d  %.1fs  eta %.0fs", n, files.count, el,
                         el / Double(n) * Double(files.count - n)))
            fflush(stdout)
        }
    }

    input.markAsFinished()
    if audioInput != nil { audioDone.wait() }
    let sem = DispatchSemaphore(value: 0)
    writer.finishWriting { sem.signal() }
    sem.wait()
    if writer.status != .completed {
        die("writer status \(writer.status.rawValue): \(String(describing: writer.error))")
    }
    print(String(format: "encoded %d frames in %.1fs", n, Date().timeIntervalSince(t0)))
    exit(0)
}

// ───────────────────────────── probe ─────────────────────────────
// 验收用：打印时长/尺寸/帧率，并给出上下 1/6 条的平均亮度（判断是否上下颠倒）
if mode == "probe" {
    guard argv.count >= 3 else { die("usage: encoder probe <file.mp4> <seconds...>") }
    let asset = AVURLAsset(url: URL(fileURLWithPath: argv[2]))
    let tracks = asset.tracks(withMediaType: .video)
    guard let tr = tracks.first else { die("no video track") }
    let audio = asset.tracks(withMediaType: .audio).count
    print(String(format: "duration=%.3fs  video=%d audio=%d  size=%.0fx%.0f  fps=%.2f",
                 CMTimeGetSeconds(asset.duration), tracks.count, audio,
                 tr.naturalSize.width, tr.naturalSize.height, tr.nominalFrameRate))

    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.requestedTimeToleranceBefore = .zero
    gen.requestedTimeToleranceAfter = .zero
    for a in argv[3...] {
        let t = Double(a)!
        let cg = try! gen.copyCGImage(at: CMTime(seconds: t, preferredTimescale: 600), actualTime: nil)
        let w = cg.width, h = cg.height
        var data = [UInt8](repeating: 0, count: w * h * 4)
        let ctx = CGContext(data: &data, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                            space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        var topL = 0.0, botL = 0.0, cnt = 0.0
        let band = h / 6
        for y in 0..<band {
            for x in stride(from: 0, to: w, by: 4) {
                let i = (y * w + x) * 4
                topL += 0.299 * Double(data[i]) + 0.587 * Double(data[i+1]) + 0.114 * Double(data[i+2])
                let j = ((h - 1 - y) * w + x) * 4
                botL += 0.299 * Double(data[j]) + 0.587 * Double(data[j+1]) + 0.114 * Double(data[j+2])
                cnt += 1
            }
        }
        print(String(format: "t=%.1fs  %dx%d  上条=%.1f  下条=%.1f", t, w, h, topL/cnt, botL/cnt))
    }
    exit(0)
}

die("unknown mode \(mode)")
