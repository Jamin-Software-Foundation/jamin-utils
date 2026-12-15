import test from "node:test";
import assert from "node:assert/strict";
import { BasicMIDI, MIDIMessage, MIDITrack } from "spessasynth_core";
import { parseYamahaSty } from "../js/styParser.js";
import { convertStyle, inspectStyle } from "../sty2kst/converter.js";

const text = value => new TextEncoder().encode(value);
const event = (ticks, status, data) => new MIDIMessage(ticks, status, Uint8Array.from(data));
const marker = (ticks, name) => event(ticks, 6, text(name));
const rules = Array.from({ length: 16 }, (_, ch) => ({ destChannel: ch, sourceRoot: 0 }));

function fixture() {
  const midi = new BasicMIDI();
  midi.timeDivision = 480;
  const track = new MIDITrack();
  track.events = [
    event(0, 0x51, [7, 0xa1, 0x20]),
    event(0, 0xc9, [0]), event(0, 0xca, [33]), event(0, 0xcb, [25]),
    marker(1920, "Main A"),
    event(1920, 0x99, [36, 100]), event(1920, 0x9a, [48, 100]), event(1920, 0x9b, [60, 100]),
    event(3840, 0x89, [36, 0]), event(3840, 0x8a, [48, 0]), event(3840, 0x8b, [60, 0]),
    marker(3840, "Main B"),
    event(3840, 0x9a, [50, 100]), event(5760, 0x8a, [50, 0])
  ];
  midi.tracks = [track];
  midi.flush();
  return midi;
}

test("converts sections, routes bass and drums, and filters all channel events", () => {
  const result = convertStyle(fixture(), rules, new Set([9, 10]));
  assert.deepEqual([...result.mapping], [[9, 9], [10, 4]]);
  const midi = BasicMIDI.fromArrayBuffer(result.midi.writeMIDI());
  const events = midi.tracks[0].events;
  assert.deepEqual(events.filter(e => e.statusByte === 6).map(e => new TextDecoder().decode(e.data)), ["ARRA_MAJ", "ARRB_MAJ"]);
  assert.ok(events.some(e => e.statusByte === 0x94 && e.data[0] === 48));
  assert.ok(events.some(e => e.statusByte === 0x84 && e.ticks === 1920));
  assert.ok(events.some(e => e.statusByte === 0x99));
  assert.ok(!events.some(e => (e.statusByte & 0xf0) === 0x90 && (e.statusByte & 15) === 2));
  assert.equal(midi.lastVoiceEventTick, 3840);
  assert.equal(result.sections[0].midi.lastVoiceEventTick, 1920);
  assert.ok(events.some(e => e.statusByte === 0xc4 && e.ticks === 1920 && e.data[0] === 33));
});

test("pads short sections to the bar length used by Jamin", () => {
  const midi = fixture();
  for (const e of midi.tracks[0].events) if (e.ticks >= 3840) e.ticks -= 960;
  midi.flush();
  const result = convertStyle(midi, rules, new Set([10]));
  assert.equal(result.sections[0].length, 1920);
  assert.equal(result.midi.tracks[0].events.find(e => e.statusByte === 6 && new TextDecoder().decode(e.data) === "ARRB_MAJ").ticks, 1920);
});

test("merges Yamaha rhythm channels into the General MIDI drum channel", () => {
  const midi = fixture();
  midi.tracks[0].events.push(event(2000, 0x98, [38, 90]), event(2100, 0x88, [38, 0]));
  midi.flush();
  const result = convertStyle(midi, rules, new Set([8, 9]));
  assert.equal(result.mapping.get(8), 9);
  assert.equal(result.mapping.get(9), 9);
  assert.ok(result.midi.tracks[0].events.some(e => e.statusByte === 0x99 && e.data[0] === 38));
});

test("releases held notes at section boundaries and ignores mid-section program changes", () => {
  const midi = fixture();
  midi.tracks[0].events = midi.tracks[0].events.filter(e => !(e.ticks === 3840 && e.statusByte === 0x8a));
  midi.tracks[0].events.push(event(2000, 0xca, [22]));
  midi.tracks[0].events.sort((a, b) => a.ticks - b.ticks);
  midi.flush();
  const result = convertStyle(midi, rules, new Set([10]));
  const first = result.sections[0].midi.tracks[0].events;
  assert.ok(first.some(e => e.statusByte === 0x84 && e.ticks === 1920 && e.data[0] === 48));
  assert.ok(!first.some(e => e.statusByte === 0xc4 && e.ticks > 0));
  assert.ok(result.sections[1].midi.tracks[0].events.some(e => e.statusByte === 0xc4 && e.data[0] === 22));
});

test("allows controllers before the first note in a section", () => {
  const midi = fixture();
  midi.tracks[0].events.push(event(2000, 0xba, [7, 100]));
  midi.tracks[0].events.find(e => e.statusByte === 0x9a && e.ticks === 1920).ticks = 2100;
  midi.tracks[0].events.sort((a, b) => a.ticks - b.ticks);
  midi.flush();
  assert.doesNotThrow(() => convertStyle(midi, rules, new Set([10])));
});

test("reports unsupported files and selections instead of producing an unusable style", () => {
  const midi = fixture();
  assert.throws(() => convertStyle(midi, rules, new Set()), /Select at least/);
  midi.tracks[0].events.unshift(event(0, 0x58, [3, 2, 24, 8]));
  assert.throws(() => inspectStyle(midi, rules), /4\/4/);
  assert.throws(() => parseYamahaSty(new ArrayBuffer(16)), /not a Yamaha/);
});

test("extracts all SMF tracks and rejects truncated tracks", () => {
  const midi = fixture();
  midi.format = 1;
  midi.tracks.push(new MIDITrack());
  const buffer = midi.writeMIDI();
  const extra = new Uint8Array(buffer.byteLength + 8);
  extra.set(new Uint8Array(buffer));
  extra.set(text("CASM"), buffer.byteLength);
  assert.equal(parseYamahaSty(extra.buffer).standardMidiBuffer.byteLength, buffer.byteLength);
  assert.throws(() => parseYamahaSty(buffer.slice(0, -1)), /Truncated/);
});

test("Jamin parses exported sections and boundary note releases", { skip: !process.env.JAMIN_PARSER }, async () => {
  const { parseKstMidiBuffer } = await import(process.env.JAMIN_PARSER);
  const result = convertStyle(fixture(), rules, new Set([9, 10]));
  const parsed = parseKstMidiBuffer(result.midi.writeMIDI(), () => {});
  assert.deepEqual([...parsed.sections.keys()], ["ARRA_MAJ", "ARRB_MAJ"]);
  const arra = parsed.sections.get("ARRA_MAJ");
  assert.equal(arra.lengthTicks, 1920);
  assert.ok(arra.playEvents.some(e => e.messageStatusByte === 0x84 && e.relTick === 1920));
  assert.ok(arra.initEvents.some(e => e.messageStatusByte === 0xc4 && e.messageData[0] === 33));
});
