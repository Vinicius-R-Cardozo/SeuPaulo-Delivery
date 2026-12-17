import UIKit
import Capacitor
import UserNotifications

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate, UNUserNotificationCenterDelegate {

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        TripLocation.shared.restore()
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        AppPush.token = deviceToken.map { String(format: "%02x", $0) }.joined()
        AppPush.changed()
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler complete: @escaping (UNNotificationPresentationOptions) -> Void) {
        guard notification.request.content.userInfo["appPush"] != nil, AppPush.enabled else { complete([]); return }
        if #available(iOS 14.0, *) { complete([.banner, .list, .sound]) }
        else { complete([.alert, .sound]) }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler complete: @escaping () -> Void) {
        DispatchQueue.main.async {
            AppPush.openNotification(response)
        }
        complete()
    }
}

@objc(AppPush)
public final class AppPush: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AppPush"
    public let jsName = "AppPush"
    public let pluginMethods: [CAPPluginMethod] = ["state", "handledRoute", "enable", "clear"].compactMap { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }
    private static weak var instance: AppPush?
    static var token: String?
    static var route: String?
    static var routeId: String?
    static var enabled = false
    private static var lastOpenedNotification: (identifier: String, date: Date)?

    override public func load() { Self.instance = self }

    static func changed() {
        Self.instance?.notifyListeners("pushChanged", data: [:])
    }

    @MainActor
    static func openNotification(_ response: UNNotificationResponse) {
        let notification = response.notification
        let info = notification.request.content.userInfo
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              info["appPush"] != nil, let path = info["route"] as? String else { return }

        let identifier = notification.request.identifier
        // UIKit can deliver the same cold-start tap to both delegates.
        if lastOpenedNotification?.identifier == identifier,
           lastOpenedNotification?.date == notification.date { return }

        lastOpenedNotification = (identifier, notification.date)
        route = path
        routeId = UUID().uuidString
        changed()
    }

    @objc func state(_ call: CAPPluginCall) {
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            if settings.authorizationStatus == .notDetermined {
                center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
                    self.report(call, allowed: granted)
                }
            } else {
                self.report(call, allowed: settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional)
            }
        }
    }

    private func report(_ call: CAPPluginCall, allowed: Bool) {
        DispatchQueue.main.async {
            if allowed && Self.token == nil { UIApplication.shared.registerForRemoteNotifications() }
            let sandbox = Bundle.main.object(forInfoDictionaryKey: "OrderPushEnvironment") as? String == "development"
            var result: PluginCallResultData = ["platform": sandbox ? "ios-sandbox" : "ios"]
            if allowed, let token = Self.token { result["token"] = token }
            if let route = Self.route {
                result["route"] = route
                result["routeId"] = Self.routeId
            }
            call.resolve(result)
        }
    }

    @objc func handledRoute(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let id = call.getString("id"), id == Self.routeId {
                Self.route = nil
                Self.routeId = nil
            }
            call.resolve()
        }
    }

    @objc func enable(_ call: CAPPluginCall) {
        DispatchQueue.main.async { Self.enabled = call.getBool("enabled") == true; call.resolve() }
    }

    @objc func clear(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            Self.enabled = false
            Self.route = nil
            Self.routeId = nil
            let center = UNUserNotificationCenter.current()
            center.getDeliveredNotifications { notes in
                center.removeDeliveredNotifications(withIdentifiers: notes.filter {
                    $0.request.content.userInfo["appPush"] != nil
                }.map { $0.request.identifier })
                call.resolve()
            }
        }
    }
}
