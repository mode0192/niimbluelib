/* eslint-disable @typescript-eslint/no-floating-promises */
import { describe, test } from "node:test";
import { deepStrictEqual, strictEqual, rejects } from "node:assert";
import { EventEmitter } from "node:events";
import { NiimbotPacket, NiimbotProtocol, PacketGenerator, PageColorType, RequestCommandId, ResponseCommandId } from "../packets";
import { EncodedImage } from "../utils";
import { buildB1ProRowGroups, sendB1ProVerifiedPage } from "../print_tasks/b1ProRowRecovery";

const image = (color: PageColorType, repeat: boolean = false): EncodedImage => ({
  pageColor: color,
  cols: 504,
  rows: 295,
  rowsData: Array.from({ length: repeat ? 1 : 295 }, (_, row) => ({
    dataType: "void" as const, rowNumber: row, repeat: repeat ? 295 : 1,
    blackPixelsCount: 0, redPixelsCount: 0,
  })),
});

/** Model of stock 2.18 slot-kind-3 reception/checkpoint handling. */
class TestPrinter extends EventEmitter {
  expected = 0;
  cutoff = 0;
  retry = false;
  stored = 0;
  committed = false;
  checkpoints = 0;
  dropped = false;

  constructor(private readonly lostRow: number | undefined, private readonly gray: boolean) { super(); }

  getClient() { return this; }

  private acknowledge(row: number, status: number) {
    this.emit("packetreceived", { packet: new NiimbotPacket(ResponseCommandId.In_PrinterCheckLine, [row >> 8, row & 255, status]) });
  }

  async send(packet: NiimbotPacket) {
    const d = packet.data;
    if (packet.command === RequestCommandId.SetPageSize) return packet;
    if (packet.command === RequestCommandId.PageEnd) {
      this.committed = true;
      return packet;
    }
    if (packet.command === RequestCommandId.PrinterCheckLine) {
      this.checkpoints++;
      const row = (d[0] << 8) | d[1];
      if (this.retry) {
        this.expected = Math.floor(row / 150) * 150;
        this.retry = false;
        this.acknowledge(row, 2);
      } else {
        this.acknowledge(row, 1);
      }
      return packet;
    }

    const offset = this.gray ? 1 : 0;
    const row = (d[offset] << 8) | d[offset + 1];
    const count = d[offset + 2];

    if (row === this.lostRow && !this.dropped) {
      this.dropped = true;
      return packet;
    }
    if (this.retry) return packet;
    if (row !== this.expected && (!this.gray || this.expected !== 0)) {
      this.cutoff = this.expected;
      this.retry = true;
      return packet;
    }

    const end = row + count;
    if (end > this.cutoff) this.stored += count;
    this.expected = end;
    if (end % 150 === 0 || end === 295) this.acknowledge(end - 1, 1);
    return packet;
  }
}

const sendPage = (p: TestPrinter, color: PageColorType, repeat = false) =>
  sendB1ProVerifiedPage(p as unknown as NiimbotProtocol, image(color, repeat),
    PacketGenerator.setPageSize13b(295, 504, 1, 0, 0), 576, 5, () => {});

describe("B1 Pro 2.18 print row recovery", () => {
  for (const color of [PageColorType.SingleColor, PageColorType.Grayscale]) {
    const gray = color === PageColorType.Grayscale;
    test(`splits repeats at actual checkpoint boundaries (mode ${color})`, () => {
      const groups = buildB1ProRowGroups(image(color, true), 576);
      deepStrictEqual(groups.map(g => g.lastRow), [149, 294]);
      deepStrictEqual(groups.map(g => g.packets.length), [1, 1]);
      deepStrictEqual(groups.map(g => g.packets[0].data[gray ? 3 : 2]), [150, 145]);
    });

    test(`normal page requires no explicit checks (mode ${color})`, async () => {
      const p = new TestPrinter(undefined, gray);
      await sendPage(p, color, true);
      strictEqual(p.stored, 295);
      strictEqual(p.checkpoints, 0);
      strictEqual(p.committed, true);
      strictEqual(p.listenerCount("packetreceived"), 0);
    });

    for (const row of [50, 150, 211]) {
      test(`recovers row ${row} without duplicate rows (mode ${color})`, async () => {
        const p = new TestPrinter(row, gray);
        await sendPage(p, color);
        strictEqual(p.stored, 295);
        strictEqual(p.checkpoints, 1);
        strictEqual(p.committed, true);
      });
    }

    for (const row of [149, 294]) {
      test(`refuses unconfirmed page at row ${row} (mode ${color})`, async () => {
        const p = new TestPrinter(row, gray);
        await rejects(sendPage(p, color), /page not committed/);
        strictEqual(p.committed, false);
        strictEqual(p.listenerCount("packetreceived"), 0);
        strictEqual(p.listenerCount("disconnect"), 0);
      });
    }
  }
});
