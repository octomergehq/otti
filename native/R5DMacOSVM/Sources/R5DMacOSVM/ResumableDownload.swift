import Foundation

final class ResumableDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let destination: URL
    private let partial: URL
    private let reporter: ProgressReporter
    private let vmName: String
    private var file: FileHandle?
    private var continuation: CheckedContinuation<URL, Error>?
    private var initialBytes: Int64 = 0
    private var receivedBytes: Int64 = 0
    private var expectedBytes: Int64 = 0
    private var session: URLSession?
    private var remoteURL: URL?
    private var restartedWithoutRange = false
    private var activeTaskIdentifier: Int?
    private let stateLock = NSLock()
    private let sessionConfiguration: URLSessionConfiguration

    init(
        destination: URL,
        reporter: ProgressReporter,
        vmName: String,
        sessionConfiguration: URLSessionConfiguration = .ephemeral
    ) {
        self.destination = destination
        partial = destination.appendingPathExtension("partial")
        self.reporter = reporter
        self.vmName = vmName
        self.sessionConfiguration = sessionConfiguration
    }

    func download(from remoteURL: URL) async throws -> URL {
        self.remoteURL = remoteURL
        try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        if FileManager.default.fileExists(atPath: destination.path) {
            reporter.emit("progress", vm: vmName, phase: "download", fraction: 1, message: "Using cached macOS restore image.")
            return destination
        }
        initialBytes = (try? FileManager.default.attributesOfItem(atPath: partial.path)[.size] as? NSNumber)?.int64Value ?? 0
        let configuration = sessionConfiguration
        configuration.timeoutIntervalForResource = 24 * 60 * 60
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        self.session = session
        return try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            self.startTask(in: session, request: self.request(for: remoteURL, offset: self.initialBytes))
        }
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard isActive(dataTask.taskIdentifier) else {
            completionHandler(.cancel)
            return
        }
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            completionHandler(.cancel)
            finish(.failure(VMError.download("Apple's restore-image server returned an unexpected response.")))
            return
        }
        do {
            if http.statusCode == 206, initialBytes > 0 {
                guard Self.contentRangeStart(http.value(forHTTPHeaderField: "Content-Range")) == initialBytes else {
                    guard !restartedWithoutRange, let remoteURL else {
                        completionHandler(.cancel)
                        finish(.failure(VMError.download("Restore-image server returned an invalid Content-Range.")))
                        return
                    }
                    restartedWithoutRange = true
                    initialBytes = 0
                    receivedBytes = 0
                    expectedBytes = 0
                    try? FileManager.default.removeItem(at: partial)
                    startTask(in: session, request: request(for: remoteURL, offset: 0))
                    completionHandler(.cancel)
                    return
                }
                file = try FileHandle(forWritingTo: partial)
                try file?.seekToEnd()
                expectedBytes = initialBytes + max(0, response.expectedContentLength)
            } else {
                FileManager.default.createFile(atPath: partial.path, contents: nil, attributes: [.posixPermissions: 0o600])
                file = try FileHandle(forWritingTo: partial)
                initialBytes = 0
                expectedBytes = max(0, response.expectedContentLength)
            }
            completionHandler(.allow)
        } catch {
            completionHandler(.cancel)
            finish(.failure(error))
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard isActive(dataTask.taskIdentifier) else { return }
        do {
            try file?.write(contentsOf: data)
            receivedBytes += Int64(data.count)
            let total = initialBytes + receivedBytes
            let fraction = expectedBytes > 0 ? min(1, Double(total) / Double(expectedBytes)) : nil
            reporter.emit(
                "progress",
                vm: vmName,
                phase: "download",
                fraction: fraction,
                message: "Downloading macOS restore image…",
                fields: ["bytes": total, "totalBytes": expectedBytes]
            )
        } catch {
            dataTask.cancel()
            finish(.failure(error))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard isActive(task.taskIdentifier) else { return }
        if let error {
            finish(.failure(VMError.download("Restore-image download failed: \(error.localizedDescription)")))
            return
        }
        do {
            try file?.synchronize()
            try file?.close()
            file = nil
            if FileManager.default.fileExists(atPath: destination.path) {
                try FileManager.default.removeItem(at: destination)
            }
            try FileManager.default.moveItem(at: partial, to: destination)
            reporter.emit("progress", vm: vmName, phase: "download", fraction: 1, message: "macOS restore image downloaded.")
            finish(.success(destination))
        } catch {
            finish(.failure(error))
        }
    }

    private func finish(_ result: Result<URL, Error>) {
        guard let continuation else { return }
        self.continuation = nil
        try? file?.close()
        file = nil
        session?.finishTasksAndInvalidate()
        session = nil
        continuation.resume(with: result)
    }

    private func request(for url: URL, offset: Int64) -> URLRequest {
        var request = URLRequest(url: url)
        request.timeoutInterval = 60
        if offset > 0 { request.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range") }
        return request
    }

    private func startTask(in session: URLSession, request: URLRequest) {
        let task = session.dataTask(with: request)
        stateLock.lock()
        activeTaskIdentifier = task.taskIdentifier
        stateLock.unlock()
        task.resume()
    }

    private func isActive(_ identifier: Int) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return activeTaskIdentifier == identifier
    }

    static func contentRangeStart(_ value: String?) -> Int64? {
        guard let value, let match = value.range(of: #"^bytes\s+(\d+)-"#, options: .regularExpression) else { return nil }
        let prefix = value[match]
        guard let numberRange = prefix.range(of: #"\d+"#, options: .regularExpression) else { return nil }
        return Int64(prefix[numberRange])
    }
}
