import UIKit

/// Over everything the app shows, its sheets and alerts too, while a chat off the record is open and the app isn't in front: the system takes its picture
/// for the app switcher then, and keeps that on the disk.
final class PrivacyCover {
    private var window: UIWindow?

    /// Plain UIKit: it has to be there at once.
    func show(_ isOn: Bool) {
        guard isOn else {
            window?.isHidden = true
            window = nil
            return
        }
        guard window == nil, let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return }
        let page = UIViewController(), sign = UIImageView(image: UIImage(systemName: "eye.slash"))
        page.view.backgroundColor = UIColor(.ground)
        page.view.accessibilityIdentifier = "privacy-cover"
        sign.tintColor = UIColor(.dim)
        sign.isAccessibilityElement = true
        sign.accessibilityLabel = "Private chat"
        sign.accessibilityIdentifier = "privacy-sign"
        sign.translatesAutoresizingMaskIntoConstraints = false
        page.view.addSubview(sign)
        NSLayoutConstraint.activate([
            sign.centerXAnchor.constraint(equalTo: page.view.centerXAnchor), sign.centerYAnchor.constraint(equalTo: page.view.centerYAnchor),
            sign.widthAnchor.constraint(equalToConstant: 56), sign.heightAnchor.constraint(equalToConstant: 44),
        ])
        let window = UIWindow(windowScene: scene)
        window.windowLevel = .alert + 1
        window.rootViewController = page
        window.isHidden = false
        window.layoutIfNeeded()
        self.window = window
    }
}
