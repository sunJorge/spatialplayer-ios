import BackgroundTasks
import Capacitor
import Foundation
import UIKit
import UserNotifications

/// "Tell me when it is finished": while the app is closed iOS wakes it now and then (when, is up to iOS), it asks the
/// server whether the listed conversions are finished and shows a local notification. No push service, no account.
/// Each address only answers "waiting", "done", "failed" or "gone"; the page's sign-in never comes here.
@objc(JobNoticePlugin)
public class JobNoticePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "JobNoticePlugin"
    public let jsName = "JobNotice"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "ask", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "watch", returnType: CAPPluginReturnPromise)
    ]

    @objc func status(_ call: CAPPluginCall) { answer(call) }

    @objc func ask(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in self.answer(call) }
    }

    /// Replaces the whole list. The user is in the app now, so notifications already shown have done their work.
    @objc func watch(_ call: CAPPluginCall) {
        let given = (call.getArray("items") ?? []).compactMap { $0 as? JSObject }.prefix(JobNotice.maxItems)
        let urls = given.compactMap { $0["url"] as? String }.filter { $0.hasPrefix("https://") || $0.hasPrefix("http://") }
        var texts: [String: [String: String]] = [:]
        for (kind, value) in call.getObject("texts") ?? [:] {
            if let t = value as? JSObject { texts[kind] = t.compactMapValues { $0 as? String } }
        }
        JobNotice.set(urls: urls, texts: texts)
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [JobNotice.noteId])
        call.resolve()
    }

    private func answer(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getNotificationSettings { s in
            let state: String
            switch s.authorizationStatus {
            case .notDetermined: state = "prompt"
            case .denied: state = "denied"
            default: state = "granted"
            }
            call.resolve(["permission": state])
        }
    }
}

enum JobNotice {
    static let taskId = "com.antigravity.spatialplayer.jobnotice"
    static let noteId = "job_notice"
    static let maxItems = 20
    private static let urlsKey = "job_notice_urls"
    private static let textsKey = "job_notice_texts"
    private static let queue = DispatchQueue(label: "job.notice")

    /// Has to run before the app has finished launching.
    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskId, using: nil) { task in run(task) }
    }

    static func set(urls: [String], texts: [String: [String: String]]) {
        queue.sync {
            UserDefaults.standard.set(urls, forKey: urlsKey)
            if !texts.isEmpty { UserDefaults.standard.set(texts, forKey: textsKey) }
        }
        schedule()
    }

    private static func urls() -> [String] { queue.sync { UserDefaults.standard.stringArray(forKey: urlsKey) ?? [] } }

    /// Removes finished ones from what is stored now: the page may have written a new list in the meantime.
    private static func drop(_ over: Set<String>) {
        queue.sync {
            let left = (UserDefaults.standard.stringArray(forKey: urlsKey) ?? []).filter { !over.contains($0) }
            UserDefaults.standard.set(left, forKey: urlsKey)
        }
    }

    static func schedule() {
        if urls().isEmpty {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskId)
            return
        }
        let request = BGAppRefreshTaskRequest(identifier: taskId)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do { try BGTaskScheduler.shared.submit(request) } catch { NSLog("JobNotice: could not be scheduled: \(error)") }
    }

    private static func run(_ task: BGTask) {
        let work = Task {
            var over = Set<String>()
            var done = false
            var failed = false
            for url in urls() {
                if Task.isCancelled { break }
                switch await ask(url) {
                case "done": over.insert(url); done = true
                case "failed": over.insert(url); failed = true
                case "gone": over.insert(url)
                default: break
                }
            }
            drop(over)
            // With the app open the page says it itself.
            let inFront = await MainActor.run { UIApplication.shared.applicationState == .active }
            if (done || failed) && !inFront { await show(done: done) }
            schedule()
            task.setTaskCompleted(success: !Task.isCancelled)
        }
        task.expirationHandler = { work.cancel() }
    }

    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 10
        c.httpShouldSetCookies = false
        return URLSession(configuration: c)
    }()

    private struct Answer: Decodable {
        struct Inner: Decodable { let state: String }
        let data: Inner
    }

    /// waiting, done, failed or gone; nil when the server did not answer.
    private static func ask(_ address: String) async -> String? {
        guard let url = URL(string: address),
              let (body, response) = try? await session.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return (try? JSONDecoder().decode(Answer.self, from: body))?.data.state
    }

    private static func show(done: Bool) async {
        let texts = queue.sync { UserDefaults.standard.dictionary(forKey: textsKey) as? [String: [String: String]] } ?? [:]
        let t = texts[done ? "done" : "failed"] ?? [:]
        let content = UNMutableNotificationContent()
        content.title = t["title"] ?? (done ? "空间视频做好了" : "这次没有做成")
        content.body = t["text"] ?? ""
        content.sound = .default
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: noteId, content: content, trigger: nil))
    }
}
