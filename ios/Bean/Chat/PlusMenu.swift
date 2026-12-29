import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Everything a message can carry or change, in the system's menu.
struct PlusMenu: View {
    @Bindable var model: ChatModel
    let view: ChatView
    @State private var pickingPhotos = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var takingPhoto = false
    @State private var pickingFile = false

    var body: some View {
        Menu {
            Section {
                Button("Photo", systemImage: "photo") { pickingPhotos = true }.disabled(room == 0)
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    Button("Camera", systemImage: "camera") { takingPhoto = true }.disabled(room == 0)
                }
                Button("File", systemImage: "doc") { pickingFile = true }
            }
            Section {
                Menu("Talk to an agent", systemImage: "person.2") { AgentChoices(model: model, view: view) }
                if !view.skills.isEmpty {
                    Menu("Use a skill", systemImage: "bolt") {
                        ForEach(view.skills, id: \.name) { skill in
                            Button { model.use(skill: skill.name) } label: {
                                Text(skill.name)
                                Text(skill.description)
                            }
                        }
                    }
                }
            }
            Section {
                choice("model", view.model, "cpu")
                choice("effort", view.effort, "gauge.with.dots.needle.50percent")
                choice("project", view.project, "folder")
            }
            if view.canIncognito || view.incognito {
                Toggle("Off the record", systemImage: "eye.slash", isOn: Binding(get: { view.incognito }, set: { _ in model.shell.tellPage("toggleIncognito") }))
            }
        } label: {
            Image(systemName: "plus").font(.system(size: 19, weight: .semibold)).foregroundStyle(Color.ink).frame(width: 46, height: 46)
                // Never interactive glass (or the glass button style) down here: it steals quick taps from a bubble's menu lying over it.
                .glassEffect(.regular, in: .circle).contentShape(.circle)
        }
        // The order as written: opening upward would turn it around.
        .menuOrder(.fixed)
        .buttonStyle(.plain).tint(.ink).accessibilityLabel("Add").accessibilityIdentifier("plus")
        .photosPicker(isPresented: $pickingPhotos, selection: $picked, maxSelectionCount: room, matching: .images)
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            Task { for item in items { add(try? await item.loadTransferable(type: Data.self)) } }
        }
        .fullScreenCover(isPresented: $takingPhoto) { Camera { add($0) }.ignoresSafeArea() }
        .fileImporter(isPresented: $pickingFile, allowedContentTypes: Self.fileTypes) { attach($0) }
    }

    private var room: Int { Draft.maxPhotos - model.draft.photos.count }
    private static let fileTypes = [.pdf, .plainText, .commaSeparatedText] + [UTType(filenameExtension: "md")].compactMap { $0 }

    @ViewBuilder private func choice(_ name: String, _ field: Field?, _ icon: String) -> some View {
        if let field, let options = field.options, !options.isEmpty {
            Picker(selection: Binding(get: { field.value }, set: { model.shell.tellPage("pick", ["field": name, "value": $0]) })) {
                ForEach(options) { option in
                    Text(option.label).tag(option.id)
                    if let detail = option.detail { Text(detail) }
                }
            } label: {
                Label(field.label, systemImage: icon)
                Text(options.first { $0.id == field.value }?.label ?? field.value)
            }
            .pickerStyle(.menu)
        }
    }

    private func add(_ data: Data?) {
        Task {
            let photo = await Task.detached { data.flatMap(Draft.Photo.init(original:)) }.value
            guard let photo else { return model.hint = "That photo couldn't be read." }
            if room > 0 { model.draft.photos.append(photo) }
        }
    }

    private func attach(_ result: Result<URL, any Error>) {
        Task {
            do {
                let url = try result.get()
                let opened = url.startAccessingSecurityScopedResource()
                defer { if opened { url.stopAccessingSecurityScopedResource() } }
                let data = try Data(contentsOf: url)
                let type = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "text/plain"
                let refused: String? = try await model.shell.ask("attachDocument", ["name": url.lastPathComponent, "data": data.base64EncodedString(), "mimeType": type])
                model.hint = refused
            } catch { model.hint = error.localizedDescription }
        }
    }
}

/// The agents, a check on the one addressed; those with an open session can be stopped or ended.
struct AgentChoices: View {
    let model: ChatModel
    let view: ChatView
    var body: some View {
        Section {
            ForEach(view.agents, id: \.who) { agent in
                Toggle(isOn: Binding(get: { view.mode == agent.who }, set: { _ in model.shell.tellPage("pickAgent", ["who": agent.who.rawValue]) })) {
                    Label { Text(agent.name) } icon: { Image(agent.who.rawValue) }
                    if let open = view.open.first(where: { $0.who == agent.who }) {
                        Text([open.stopping ? "Stopping" : open.busy ? "Working" : "Open", open.project].compactMap { $0 }.joined(separator: " · "))
                    }
                }
            }
        }
        ForEach(view.open, id: \.who) { open in
            Section {
                if open.busy {
                    Button("Stop \(open.who.name)", systemImage: "stop.circle") { model.shell.tellPage("stopAgent", ["who": open.who.rawValue]) }.disabled(open.stopping)
                }
                Button("End \(open.who.name)", systemImage: "xmark.circle", role: .destructive) { model.shell.tellPage("endAgent", ["who": open.who.rawValue]) }
            }
        }
    }
}

extension Draft.Photo {
    private static let maxBytes = 10_000_000

    /// PNG and JPEG go as they are; anything else (HEIC), or too big, becomes a JPEG.
    init?(original data: Data) {
        guard let thumbnail = UIImage.shrunk(data, maxPixels: 256) else { return nil }
        let png = data.starts(with: [0x89, 0x50, 0x4E, 0x47]), jpeg = data.starts(with: [0xFF, 0xD8, 0xFF])
        if png || jpeg, data.count < Self.maxBytes {
            self.init(data: data, mimeType: png ? "image/png" : "image/jpeg", thumbnail: thumbnail)
            return
        }
        guard let small = UIImage.shrunk(data, maxPixels: 3000)?.jpegData(compressionQuality: 0.85), small.count < Self.maxBytes else { return nil }
        self.init(data: small, mimeType: "image/jpeg", thumbnail: thumbnail)
    }
}

private struct Camera: UIViewControllerRepresentable {
    let onPhoto: (Data?) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_: UIImagePickerController, context _: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let camera: Camera
        init(_ camera: Camera) { self.camera = camera }
        func imagePickerController(_: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            camera.dismiss()
            camera.onPhoto((info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 0.85))
        }
        func imagePickerControllerDidCancel(_: UIImagePickerController) { camera.dismiss() }
    }
}
