import BeanLink
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Where the person writes: always, also without a connection. What can't be sent now says why.
struct Composer: View {
    let shell: Shell
    let mac: Mac
    let chat: UUID
    @Bindable var talk: Talk
    @State private var isPicking = false
    @State private var isShooting = false
    @State private var isChoosing = false
    @State private var isLinking = false
    /// The project is asked for, and then it goes out.
    @State private var isPlacing = false
    @State private var picked: [PhotosPickerItem] = []
    @FocusState private var isWriting: Bool
    @Environment(\.dynamicTypeSize) private var size

    private var meta: JSON? { shell.view(of: chat)?.meta }
    private var isLive: Bool { shell.isCurrent(chat) }

    var body: some View {
        let blocked = shell.blocked(chat)
        VStack(alignment: .leading, spacing: 6) {
            waiting
            AgentStrip(shell: shell, chat: chat, talk: talk)
            if let skills = Say.menu(talk.text, shell.skills) { menu(skills) }
            if let quote = talk.quote { chip("Replying to \(quote.from == "user" ? "yourself" : Names(bean: shell.bean).of(quote.from)): \(quote.text)", "arrowshape.turn.up.left", remove: "Don't reply to it") { talk.quote = nil } }
            if let document = shell.document(in: chat) {
                chip(document.name, "doc.text", remove: "Take the document off") { act { try await shell.pin(nil, for: talk) } }.disabled(shell.state != .live).accessibilityIdentifier("document")
            }
            if !talk.photos.isEmpty || talk.adding > 0 { photos }
            if let problem = talk.problem { line(problem, .problem).accessibilityIdentifier("send-problem") }
            if let blocked, shell.state != .live || !talk.isEmpty { line(blocked, .dim).accessibilityIdentifier("send-blocked") }
            HStack(alignment: .bottom, spacing: 4) {
                add
                TextField("Message", text: $talk.text, prompt: Text("Message").foregroundStyle(Color.dim), axis: .vertical)
                    .lineLimit(1...(size.isAccessibilitySize ? 3 : 6)).focused($isWriting).foregroundStyle(Color.ink)
                    .padding(.horizontal, 12).padding(.vertical, 10).frame(minHeight: 44).background(Color.cell, in: .rect(cornerRadius: 20))
                    .accessibilityIdentifier("composer")
                if let turn = meta?["turn"], let id = turn["id"]?.text {
                    round("stop.fill", "Stop", isOn: isLive && turn["stopping"] != .bool(true)) { act { try await shell.stop(.turn(id), in: chat) } }.accessibilityIdentifier("stop")
                }
                round("arrow.up", "Send", isOn: blocked == nil && !talk.isEmpty) { if shell.needsProject(chat) { isPlacing = true } else { shell.send(in: chat) } }
                    .keyboardShortcut(.return, modifiers: .command).accessibilityHint(blocked ?? "").accessibilityIdentifier("send")
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(maxWidth: 784)
        .frame(maxWidth: .infinity)
        .background(Color.ground.ignoresSafeArea(edges: .bottom))
        .photosPicker(isPresented: $isPicking, selection: $picked, maxSelectionCount: max(1, Photos.most - talk.photos.count), matching: .images)
        .onChange(of: picked) {
            let items = picked
            guard !items.isEmpty else { return }
            picked = []
            for item in items { attach { try? await item.loadTransferable(type: Data.self) } }
        }
        .fullScreenCover(isPresented: $isShooting) {
            Camera { image in
                isShooting = false
                if let image { attach { image.jpegData(compressionQuality: 0.9) } }
            }
            .ignoresSafeArea()
        }
        .fileImporter(isPresented: $isChoosing, allowedContentTypes: [.pdf]) { if case .success(let file) = $0 { pin(file) } }
        .sheet(isPresented: $isLinking) {
            NotePicker(shell: shell) { slug in
                isLinking = false
                if slug != meta?["noteSlug"]?.text { act { try await shell.intend(.setNote(slug: slug), in: chat) } }
            } done: { isLinking = false }
        }
        .sheet(isPresented: $isPlacing) {
            ProjectSheet(shell: shell, agents: Agents.names(Agents.route(talk.text, to: talk.to).agents, Names(bean: shell.bean)), last: talk.project) { path in
                isPlacing = false
                talk.project = path
                shell.send(in: chat, project: path)
            } done: { isPlacing = false }
        }
        .task(id: talk.text.hasPrefix("/") && shell.state == .live) { if talk.text.hasPrefix("/") { shell.askSkills() } }
        .onChange(of: talk.quote) { if talk.quote != nil { isWriting = true } }
    }

    // MARK: what it looks like

    /// What was sent and isn't in the chat yet.
    @ViewBuilder private var waiting: some View {
        ForEach(talk.sent) { one in
            let isChecking = talk.isChecking(one.id)
            entry(Say.typed(one.send), isChecking ? "Checking…" : "Sending…") {
                // Nobody knows whether it is there: the person looks, and decides.
                if isChecking {
                    LinkButton(title: "Edit") { talk.giveBack(one.id, because: nil) }
                    LinkButton(title: "Dismiss") { talk.drop(one.id) }
                }
            }
            .accessibilityIdentifier("sent")
        }
        ForEach(meta?["queue"]?.list ?? [], id: \.self) { one in
            let id = one["id"]?.text ?? "", isUnsent = one["unsent"] == .bool(true)
            entry(one["text"]?.text ?? "", isUnsent ? "Not sent yet" : "Waiting for \(shell.bean)") {
                if isUnsent { LinkButton(title: "Send") { act { try await shell.queued(id, .resend, in: chat) } } }
                LinkButton(title: "Cancel") { act { try await shell.queued(id, .cancel, in: chat) } }
            }
            .disabled(!isLive)
            .accessibilityIdentifier("queued")
        }
    }

    private func entry(_ text: String, _ state: String, @ViewBuilder buttons: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: text.isEmpty ? "Photos" : text).lineLimit(2).foregroundStyle(Color.ink)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) {
                    Text(verbatim: state).foregroundStyle(Color.dim)
                    buttons()
                }
                .fixedSize()
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: state).foregroundStyle(Color.dim)
                    buttons()
                }
            }
        }
        .font(.footnote).accessibilityElement(children: .contain)
    }

    private func menu(_ skills: [SkillInfo]) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if skills.isEmpty { Text("No skill by that name.").font(.footnote).foregroundStyle(Color.dim).frame(minHeight: 44) }
                ForEach(skills, id: \.name) { skill in
                    Button {
                        talk.text = "/\(Say.slug(skill.name)) "
                        isWriting = true
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: "/\(Say.slug(skill.name))").bold().foregroundStyle(Color.ink)
                            Text(verbatim: skill.isBeans ? "Runs on \(mac.name)" : "Background agent on \(mac.name)").font(.footnote).foregroundStyle(Color.dim)
                        }
                        .multilineTextAlignment(.leading).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
                    }
                    .buttonStyle(.plain).accessibilityElement(children: .combine).accessibilityHint(skill.description).accessibilityIdentifier("skill-\(Say.slug(skill.name))")
                }
            }
            .padding(.horizontal, 12)
        }
        .frame(maxHeight: 220).fixedSize(horizontal: false, vertical: true)
        .background(Color.cell, in: .rect(cornerRadius: 12))
    }

    private var photos: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(Array(talk.photos.enumerated()), id: \.element.id) { at, photo in
                    Button { talk.photos.removeAll { $0.id == photo.id } } label: {
                        Thumb(photo: photo).overlay(alignment: .topTrailing) { Image(systemName: "xmark.circle.fill").foregroundStyle(Color.ink, Color.cell).padding(2) }
                    }
                    .buttonStyle(.plain).accessibilityLabel("Take out photo \(at + 1)").accessibilityIdentifier("photo")
                }
                if talk.adding > 0 { ProgressView().frame(width: 64, height: 64).accessibilityLabel("Getting the photos ready") }
            }
        }
        .scrollIndicators(.hidden)
    }

    private var add: some View {
        Menu {
            Button("Photos", systemImage: "photo.on.rectangle") { isPicking = true }.disabled(isFull)
            if UIImagePickerController.isSourceTypeAvailable(.camera) { Button("Take Photo", systemImage: "camera") { isShooting = true }.disabled(isFull) }
            Button("PDF", systemImage: "doc.text") { isChoosing = true }.disabled(shell.state != .live)
            Button("Ask an Agent", systemImage: "at") {
                if Mentions.token(talk.text) == nil { talk.text += talk.text.isEmpty || talk.text.last!.isWhitespace ? "@" : " @" }
                isWriting = true
                shell.askAgents() // one may have been turned on since
            }
            Button("Note", systemImage: "note.text") { isLinking = true }.disabled(!isLive)
        } label: { Image(systemName: "plus").font(.title3).frame(width: 44, height: 44).contentShape(.rect) }
            .buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityLabel("Attach").accessibilityIdentifier("attach")
    }
    private var isFull: Bool { talk.photos.count + talk.adding >= Photos.most }

    private func chip(_ text: String, _ symbol: String, remove: String, _ act: @escaping () -> Void) -> some View {
        HStack(spacing: 8) {
            Image(systemName: symbol).foregroundStyle(Color.dim).accessibilityHidden(true)
            Text(verbatim: text).lineLimit(2).foregroundStyle(Color.ink).frame(maxWidth: .infinity, alignment: .leading)
            Button(action: act) { Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(.rect) }.buttonStyle(.plain).foregroundStyle(Color.accentInk).accessibilityLabel(remove)
        }
        .font(.footnote).padding(.leading, 12).background(Color.cell, in: .rect(cornerRadius: 12)).accessibilityElement(children: .contain)
    }

    private func line(_ text: String, _ color: Color) -> some View {
        Text(verbatim: text).font(.footnote).foregroundStyle(color).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 4)
    }

    private func round(_ symbol: String, _ label: String, isOn: Bool, _ act: @escaping () -> Void) -> some View {
        Button(action: act) {
            Image(systemName: symbol).font(.body.bold()).foregroundStyle(isOn ? Color.onAccent : .dim).frame(width: 36, height: 36).background(isOn ? Color.accentInk : .quiet, in: .circle)
                .frame(width: 44, height: 44).contentShape(.rect)
        }
        .buttonStyle(.plain).disabled(!isOn).accessibilityLabel(label)
    }

    // MARK: what it does

    private func act(_ what: @escaping () async throws -> Void) {
        talk.problem = nil
        Task { do { try await what() } catch { talk.problem = (error as? LinkEnd)?.message(host: mac.name) ?? error.localizedDescription } }
    }

    private func attach(_ get: @escaping () async -> Data?) {
        talk.problem = nil
        talk.adding += 1
        Task {
            defer { talk.adding -= 1 }
            guard let data = await get(), let photo = await Photos.prepare(data) else { return talk.problem = Photos.problem }
            if talk.photos.count < Photos.most { talk.photos.append(photo) }
        }
    }

    /// Read where it is: no copy of it stays here.
    private func pin(_ file: URL) {
        act {
            let data = try await Self.read(file)
            guard data.count <= Photos.mostBytes else { throw Shell.Refused(why: "That PDF is too large (10 MB at most).") }
            try await shell.pin((data, file.lastPathComponent), for: talk)
        }
    }

    @concurrent private static func read(_ file: URL) async throws -> Data {
        let isOpen = file.startAccessingSecurityScopedResource()
        defer { if isOpen { file.stopAccessingSecurityScopedResource() } }
        if let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > Photos.mostBytes { throw Shell.Refused(why: "That PDF is too large (10 MB at most).") }
        return try Data(contentsOf: file)
    }
}

/// Decoded once, not with each letter that is typed.
private struct Thumb: View {
    let photo: Photo
    @State private var image: UIImage?

    var body: some View {
        Group { if let image { Image(uiImage: image).resizable().scaledToFill() } else { Color.cell } }
            .frame(width: 64, height: 64).clipShape(.rect(cornerRadius: 10))
            .task { image = await UIImage(data: photo.image.data)?.byPreparingThumbnail(ofSize: CGSize(width: 192, height: 192)) }
    }
}

/// The system's, which hands a photo over in memory.
private struct Camera: UIViewControllerRepresentable {
    let took: (UIImage?) -> Void

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let took: (UIImage?) -> Void
        init(took: @escaping (UIImage?) -> Void) { self.took = took }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) { took(info[.originalImage] as? UIImage) }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { took(nil) }
    }

    func makeCoordinator() -> Coordinator { Coordinator(took: took) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ picker: UIImagePickerController, context: Context) {}
}
