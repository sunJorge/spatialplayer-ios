import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        let vc = SpatialBridgeViewController()
        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = vc

        var nonGameLoopContexts = Set<UIOpenURLContext>()
        for ctx in connectionOptions.urlContexts {
            if ctx.url.scheme?.lowercased() == "firebase-game-loop" {
                SpatialGameLoopRunner.shared.handleLaunchUrl(
                    ctx.url,
                    viewController: vc,
                    completionScheme: "firebase-game-loop-complete://"
                )
            } else {
                nonGameLoopContexts.insert(ctx)
            }
        }

        window?.makeKeyAndVisible()

        if nonGameLoopContexts.count == connectionOptions.urlContexts.count {
            SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
        } else if !nonGameLoopContexts.isEmpty {
            SceneDelegateProxy.shared.scene(scene, openURLContexts: nonGameLoopContexts)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        var remaining = Set<UIOpenURLContext>()
        let vc = window?.rootViewController as? SpatialBridgeViewController
        for ctx in URLContexts {
            if ctx.url.scheme?.lowercased() == "firebase-game-loop" {
                SpatialGameLoopRunner.shared.handleLaunchUrl(
                    ctx.url,
                    viewController: vc,
                    completionScheme: "firebase-game-loop-complete://"
                )
            } else {
                remaining.insert(ctx)
            }
        }
        if !remaining.isEmpty {
            SceneDelegateProxy.shared.scene(scene, openURLContexts: remaining)
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
