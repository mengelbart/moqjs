import { StreamReader } from "./stream_reader";
import { parseServerSetup } from "./wire/control";
import type { SetupOptions } from "./wire/control";
import {
  DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  readControlMessageBody,
  readControlMessageFrame,
} from "./wire/framing";
import type { ControlMessageFrame } from "./wire/framing";

// Reads messages from the peer's control stream after its stream type.
export class ControlStreamReader {
  private reader: StreamReader;
  private maxSize: number;

  constructor(
    reader: StreamReader,
    maxSize = DEFAULT_MAX_CONTROL_MESSAGE_SIZE,
  ) {
    this.reader = reader;
    this.maxSize = maxSize;
  }

  // Reads the SETUP body that follows the stream type.
  async readSetup(): Promise<SetupOptions> {
    const body = await this.reader.readWire((r) =>
      readControlMessageBody(r, DEFAULT_MAX_CONTROL_MESSAGE_SIZE),
    );
    return parseServerSetup(body);
  }

  // Returns null when the peer closes the stream at a message boundary.
  async read(): Promise<ControlMessageFrame | null> {
    if (await this.reader.atEof()) {
      return null;
    }
    return this.reader.readWire((r) =>
      readControlMessageFrame(r, this.maxSize),
    );
  }

  async cancel(code?: number): Promise<void> {
    await this.reader.cancel(code);
  }
}
