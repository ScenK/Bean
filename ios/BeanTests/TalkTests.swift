import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import Bean
@testable import BeanLink

@MainActor
final class TalkTests: XCTestCase {
    private func row(_ kind: String, _ more: [String: JSON], id: String = "r") -> WireRow { WireRow(id: id, kind: kind, more) }

    /// A picture in any format this device writes.
    private func picture(_ type: UTType, width: Int, height: Int) throws -> Data {
        let data = NSMutableData()
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(UIColor.red.cgColor)
        context.fill(CGRect(x: 0, y: 0, width: width / 2, height: height))
        let to = try XCTUnwrap(CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(to, try XCTUnwrap(context.makeImage()), nil)
        XCTAssertTrue(CGImageDestinationFinalize(to))
        return data as Data
    }

    func testAPhotoBecomesAJPEGOfAModestSize() async throws {
        for type in [UTType.heic, .png] {
            let made = await Photos.prepare(try picture(type, width: 4000, height: 3000)), photo = try XCTUnwrap(made)
            XCTAssertEqual(photo.image.mimeType, "image/jpeg")
            XCTAssertEqual(photo.image.data.prefix(3), Data([0xFF, 0xD8, 0xFF]))
            let image = try XCTUnwrap(UIImage(data: photo.image.data))
            XCTAssertEqual(image.size, CGSize(width: 2048, height: 1536))
            XCTAssertLessThan(photo.image.data.count, Photos.mostBytes)
        }
        let none = await Photos.prepare(Data("no picture".utf8))
        XCTAssertNil(none)
    }

    /// Each may have 10 MiB, but all go in one frame of 16, in base64.
    func testWhatIsTooLargeForOneFrameIsKnownBefore() async {
        func send(_ bytes: Int) -> RoomSend {
            RoomSend(chatId: UUID(), mountId: UUID(), clientMsgId: UUID(), message: "Look", images: (0..<4).map { _ in ImageData(data: Data(count: bytes), mimeType: "image/jpeg") })
        }
        let small = await Photos.fits(send(2_900_000)), large = await Photos.fits(send(3_200_000))
        XCTAssertTrue(small)
        XCTAssertFalse(large)
    }

    func testASkillRunsByItsName() throws {
        func skill(_ name: String, target: String? = "chat", enabled: Bool? = nil) -> SkillInfo { SkillInfo(name: name, description: "", enabled: enabled, target: target, body: "---\ntarget: chat\n---\n\n# Do it\n") }
        let skills = [skill("Draft reply"), skill("review-pr", target: nil), skill("old", enabled: false)]
        XCTAssertEqual(Say.menu("/", skills)?.map(\.name), ["Draft reply", "review-pr"])
        XCTAssertEqual(Say.menu("/rep", skills)?.count, 1)
        XCTAssertNil(Say.skill("/old", skills))
        XCTAssertEqual(Say.menu("/zzz", skills)?.count, 0)
        XCTAssertNil(Say.menu("/draft-reply now", skills))
        XCTAssertNil(Say.menu("hello", skills))
        let hit = try XCTUnwrap(Say.skill(" /draft-reply  thank them ", skills))
        XCTAssertEqual(Say.prompt(hit.skill, hit.rest), "# Do it\n\n## Task\nthank them")
        XCTAssertEqual(Say.prompt(hit.skill, ""), "# Do it")
        // A background agent's: the card the core would make.
        let run = try XCTUnwrap(Say.skill("/review-pr 7", skills)), card = try XCTUnwrap(Card(Say.card(run.skill, run.rest, id: "k")))
        XCTAssertFalse(run.skill.isBeans)
        XCTAssertEqual(card.title, "review-pr")
        XCTAssertEqual(card.parts, [.text("7"), .fold("Prompt", "# Do it\n\n## Task\n7")])
        let send = RoomSend(chatId: UUID(), mountId: UUID(), clientMsgId: UUID(), message: "# Do it", source: .skill, display: Say.display(hit.skill, hit.rest))
        XCTAssertEqual(send.display, "▶ Draft reply — thank them")
        XCTAssertEqual(Say.typed(send), "/draft-reply thank them")
    }

    func testWhatAMessageOffers() {
        func offered(_ kind: String, _ more: [String: JSON], isPrivate: Bool = false) -> [String] { Reactions.offered(row(kind, more), isPrivate: isPrivate).map(\.name) }
        let feedback = ["thumbs_up", "heart", "thumbs_down"]
        XCTAssertEqual(offered("reply", ["target": .string("t")]), feedback + ["seedling"])
        XCTAssertEqual(offered("reply", ["target": .string("t")], isPrivate: true), feedback)
        XCTAssertEqual(offered("reply", ["target": .string("t"), "agent": .string("claude")]), [])
        XCTAssertEqual(offered("reply", ["target": .string("t"), "streaming": .bool(true)]), [])
        XCTAssertEqual(offered("user", [:]), [])
        XCTAssertEqual(offered("post", ["postKind": .string("reminder")]), ["seedling", "alarm"])
        XCTAssertEqual(offered("post", ["postKind": .string("pulse"), "seed": .object([:])]), feedback + ["seedling", "check"])
        XCTAssertEqual(offered("dm", ["role": .string("user")]), [])

        XCTAssertNil(Said.words(row("reply", ["text": .string("Hm"), "streaming": .bool(true)])))
        XCTAssertNil(Said.words(row("user", ["text": .string("(image)")])))
        XCTAssertEqual(Said.quote(row("user", ["text": .string("long prompt"), "display": .string("▶ plan")])), RoomQuote(id: "r", from: "user", text: "▶ plan"))
        XCTAssertEqual(Said.quote(row("reply", ["text": .string("Yes"), "agent": .string("codex")]))?.from, "codex")
        XCTAssertLessThanOrEqual(Said.quote(row("reply", ["text": .string(String(repeating: "🌱", count: 1500))]))!.text.utf16.count, 2000)
    }

    func testWhatCanBeUndoneOrTriedAgain() {
        func undo(_ kind: String, _ state: String?) -> Bool? { RowActs.undo(row(kind, state.map { ["state": .string($0)] } ?? [:])) }
        XCTAssertEqual(["undone", "kept", "undoing"].map { undo("memory", $0) }, [nil, nil, false])
        XCTAssertEqual(undo("memory", nil), true)
        XCTAssertEqual(["saved", "undoing", "error", "restored", "kept"].map { undo("forgot", $0) }, [true, false, true, nil, nil])

        let turn = row("user", ["text": .string("Hi"), "source": .string("typed")], id: "u1")
        func failed(_ id: String, edit: Bool = false, of turn: String = "u1") -> WireRow { row("status", ["retry": .object(["turn": .string(turn), "edit": .bool(edit)])], id: id) }
        XCTAssertEqual(RowActs.retry([turn, failed("s1"), failed("s2")])?.row.id, "s2")
        XCTAssertNil(RowActs.retry([turn, failed("s1"), row("user", [:], id: "u2")]), "an older one is never run again")
        XCTAssertNil(RowActs.retry([row("user", ["source": .string("skill")], id: "u1"), failed("s1", edit: true)]))
    }

    /// Word for word, on both devices.
    func testWhatAPrivateChatSays() {
        for device in ["iPhone", "iPad"] {
            let words = PrivateWords(mac: "One", device: device)
            XCTAssertEqual(words.start, "This chat won't be remembered or kept in history. It ends if Bean closes on this \(device).")
            XCTAssertEqual(words.unreachable(.seconds(61)), "Can't reach One. This private chat ends there in about 2 min.")
            XCTAssertEqual(words.unreachable(.zero), "Can't reach One. This private chat may have ended there.")
            XCTAssertEqual(words.endedOffline, "Can't reach One. It ends this chat when Bean reconnects, or within about 30 minutes.")
        }
        XCTAssertEqual(PrivateWords(mac: "One").another, "There is a private chat on One already. End that one first.")
        XCTAssertEqual(PrivateWords.ended, "This private chat has ended.")
        XCTAssertEqual("\(PrivateWords.endTitle) \(PrivateWords.end(agents: []))", "End private chat? Bean keeps nothing of it.")
        let rows = [row("user", ["targets": .array([.string("bean"), .string("claude")])]), row("reply", ["agent": .string("claude")])]
        XCTAssertEqual(PrivateWords.end(agents: PrivateWords.agents(rows, Names())), "Bean keeps nothing of it. Claude Code keeps its own transcript.")
        XCTAssertEqual(PrivateWords.end(agents: ["Claude Code", "Codex"]), "Bean keeps nothing of it. Claude Code and Codex keep their own transcripts.")
    }
}
