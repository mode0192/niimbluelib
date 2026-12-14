import { EncodedImage } from "../utils";
import { HeartbeatType, NiimbotPacket, PacketGenerator, LabelType, PageColorType } from "../packets";
import { AbstractPrintTask } from "./AbstractPrintTask";
import { sendB1ProVerifiedPage } from "./b1ProRowRecovery";

/**
 * @category Print tasks
 */
export class D110MV4PrintTask extends AbstractPrintTask {
  override printInit(): Promise<void> {
    const pkts: NiimbotPacket[] = [];

    if (
      (this.printOptions.tubeWidthMm !== undefined || this.printOptions.tubeType !== undefined) &&
      this.printOptions.labelType !== LabelType.Continuous
    ) {
      throw new Error("When using tube parameters, labelType must set to Continuous");
    }

    pkts.push(
      PacketGenerator.setLabelType(this.printOptions.labelType),
      PacketGenerator.setDensity(this.printOptions.density),
    );

    if (this.printOptions.tubeType !== undefined && this.printOptions.tubeWidthMm !== undefined) {
      pkts.push(PacketGenerator.setTubeTypeAndWidth(this.printOptions.tubeType, this.printOptions.tubeWidthMm));
    }

    if (this.printOptions.halfCut !== undefined) {
      pkts.push(PacketGenerator.setHalfCut(this.printOptions.halfCut));
    }

    pkts.push(
      PacketGenerator.printStart9b(this.printOptions.totalPages, this.printOptions.pageColor, this.printOptions.speed),
    );

    return this.protocol.sendAll(pkts);
  }

  override async printPage(image: EncodedImage, quantity?: number): Promise<void> {
    this.validatePage(image, quantity ?? 1);

    // B21_PRO does not respond on first packet after PrintStart if using Bluetooth connection.
    // Originally PrintStatus is sent, no response waited.
    const statusPacket = PacketGenerator.printStatus();
    statusPacket.oneWay = true;
    await this.protocol.send(statusPacket);

    const sizePacket = PacketGenerator.setPageSize13b(image.rows, image.cols, quantity ?? 1, this.printOptions.cutHeight, this.printOptions.cutType);
    const printer = this.protocol.getClient().getPrinterInfo();

    // Keep the experimental recovery specific to the verified model/firmware.
    if (printer.modelId === 0x1001 && printer.softwareVersion?.split("/")[0] === "2.18" &&
      (image.pageColor === PageColorType.SingleColor || image.pageColor === PageColorType.Grayscale)) {
      return sendB1ProVerifiedPage(this.protocol, image, sizePacket, this.printheadPixels(),
        this.printOptions.pageTimeoutMs, this.makePacketProgressCallback());
    }

    return this.protocol.sendAll(
      [
        sizePacket,
        ...PacketGenerator.writeImageData(image, { printheadPixels: this.printheadPixels() }),
        PacketGenerator.pageEnd(),
      ],
      this.printOptions.pageTimeoutMs,
      this.makePacketProgressCallback(),
    );
  }

  override waitForFinished(): Promise<void> {
    this.protocol.setPacketTimeout(this.printOptions.statusTimeoutMs);

    return this.protocol
      .waitUntilPrintFinishedByStatusPoll(this.printOptions.totalPages ?? 1, this.printOptions.statusPollIntervalMs)
      .finally(() => this.protocol.setDefaultPacketTimeout());
  }

  override async printEnd(): Promise<boolean> {
    // B21_PRO drops the first packet after PrintEnd.
    // Originally `Heartbeat` is sent, no response waited.
    const pkt = PacketGenerator.heartbeat(HeartbeatType.Advanced1);
    pkt.oneWay = true;

    const result = await this.protocol.printEnd();

    await this.protocol.send(pkt);

    this.emitPrintEndEvent();

    return result;
  }

  override isSupportColor(pageColor: PageColorType): boolean {
    return (
      pageColor === PageColorType.SingleColor ||
      pageColor === PageColorType.DoubleColor ||
      pageColor === PageColorType.Grayscale
    );
  }
}
