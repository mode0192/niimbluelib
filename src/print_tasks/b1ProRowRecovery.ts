import { NiimbotPacket, NiimbotProtocol, PacketGenerator, ResponseCommandId } from "../packets";
import { PacketReceivedEvent } from "../events";
import { EncodedImage, ImageRow } from "../utils";

const CHECKPOINT_ROWS = 150;
const MAX_ATTEMPTS = 3;

type RowGroup = { lastRow: number; packets: NiimbotPacket[] };

/** Split repeats at the automatic acknowledgment boundaries of B1 Pro 2.18. */
export function buildB1ProRowGroups(image: EncodedImage, printheadPixels?: number): RowGroup[] {
  const groups: RowGroup[] = [];
  let next = 0;
  let rowsData: ImageRow[] = [];

  for (const row of image.rowsData) {
    if (row.dataType === "check") continue;
    if (row.rowNumber !== next || !Number.isInteger(row.repeat) || row.repeat < 1 || next + row.repeat > image.rows) {
      throw new Error("Non-contiguous B1 Pro image rows");
    }

    let remaining = row.repeat;
    while (remaining > 0) {
      const count = Math.min(remaining, CHECKPOINT_ROWS - next % CHECKPOINT_ROWS);
      rowsData.push({ ...row, rowNumber: next, repeat: count });
      next += count;
      remaining -= count;

      if (next % CHECKPOINT_ROWS === 0 || next === image.rows) {
        groups.push({
          lastRow: next - 1,
          packets: PacketGenerator.writeImageData({ ...image, rowsData }, { printheadPixels }),
        });
        rowsData = [];
      }
    }
  }

  if (!next || next !== image.rows) throw new Error("Incomplete B1 Pro image rows");
  return groups;
}

/** Listen for a fresh reply; never consume a cached D3 from an earlier page. */
async function sendWithCheckpoint(
  protocol: NiimbotProtocol,
  packet: NiimbotPacket,
  lastRow: number,
  timeout: number,
): Promise<number | undefined> {
  const client = protocol.getClient();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settle!: (status: number | undefined) => void;
  const response = new Promise<number | undefined>((resolve) => { settle = resolve; });
  const listener = ({ packet: reply }: PacketReceivedEvent) => {
    if (reply.command !== ResponseCommandId.In_PrinterCheckLine || reply.dataLength !== 3) return;
    const row = (reply.data[0] << 8) | reply.data[1];
    if (row === lastRow) settle(reply.data[2]);
  };
  const disconnected = () => settle(undefined);
  client.on("packetreceived", listener);
  client.on("disconnect", disconnected);
  try {
    await protocol.send(packet, timeout);
    timer = setTimeout(() => settle(undefined), Math.min(timeout, 1000));
    return await response;
  } finally {
    clearTimeout(timer);
    client.off("packetreceived", listener);
    client.off("disconnect", disconnected);
  }
}

/**
 * Experimental B1 Pro 2.18 recovery. Only spontaneous D3 responses
 * confirm reception; explicit 0x86 can echo a row that never arrived.
 */
export async function sendB1ProVerifiedPage(
  protocol: NiimbotProtocol,
  image: EncodedImage,
  sizePacket: NiimbotPacket,
  printheadPixels: number | undefined,
  timeout: number,
  onProgress: (current: number, total: number) => void,
): Promise<void> {
  const groups = buildB1ProRowGroups(image, printheadPixels);
  const total = groups.reduce((sum, group) => sum + group.packets.length, 2);
  let sent = 1;
  onProgress(sent, total);
  await protocol.send(sizePacket, timeout);

  for (const group of groups) {
    let confirmed = false;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      for (const packet of group.packets.slice(0, -1)) {
        if (attempt === 0) onProgress(++sent, total);
        await protocol.send(packet, timeout);
      }

      if (attempt === 0) onProgress(++sent, total);
      const status = await sendWithCheckpoint(protocol, group.packets[group.packets.length - 1], group.lastRow, timeout);

      if (status === 1) {
        confirmed = true;
        if (attempt > 0) console.info(`B1 Pro: recovered rows through ${group.lastRow}`);
        break;
      }

      if (attempt + 1 === MAX_ATTEMPTS) break;
      if (status !== 2) {
        // Status 2 rewinds the expected row to the start of the group.
        // Already stored rows are protected by the stock replay cutoff.
        // A manual status 1 does not prove reception.
        const checkpoint = PacketGenerator.checkLine(group.lastRow);
        checkpoint.oneWay = true;
        const retry = await sendWithCheckpoint(protocol, checkpoint, group.lastRow, timeout);
        if (retry !== 2) break;
      }

      console.warn(`B1 Pro: retransmitting row group ending at ${group.lastRow}`);
    }

    if (!confirmed) {
      throw new Error(`B1 Pro: printer did not confirm rows through ${group.lastRow}; page not committed`);
    }
  }

  onProgress(total, total);
  await protocol.send(PacketGenerator.pageEnd(), timeout);
}
