import { MAX_OBJECT_PAYLOAD_LENGTH } from "./buffer";
import {
  decodeObjectStreamHeader,
  decodeStreamHeaderGroup,
  decodeStreamHeaderGroupObject,
  decodeStreamHeaderTrack,
  decodeStreamHeaderTrackObject,
} from "./data_messages";
import type {
  ObjectMsg,
  StreamHeaderGroup,
  StreamHeaderTrack,
} from "./data_messages";
import { MessageType } from "./message_type";
import type { StreamReader } from "./stream_reader";

type DecoderState =
  | { kind: "init" }
  | { kind: "track"; header: StreamHeaderTrack }
  | { kind: "group"; header: StreamHeaderGroup }
  | { kind: "done" };

// Decodes the objects of one incoming unidirectional data stream.
export class ObjectStreamDecoder {
  private reader: StreamReader;
  private state: DecoderState = { kind: "init" };

  constructor(reader: StreamReader) {
    this.reader = reader;
  }

  // Returns null when the stream ends cleanly at an object boundary.
  async next(): Promise<ObjectMsg | null> {
    if (this.state.kind === "init") {
      return this.readHeader();
    }
    return this.readObject();
  }

  private async readHeader(): Promise<ObjectMsg | null> {
    const mt = await this.reader.readVarint();
    console.log("decoding message type", mt);

    switch (mt) {
      case MessageType.ObjectStream: {
        const header = await this.reader.read(decodeObjectStreamHeader);
        const objectPayload = await this.reader.readToEnd(
          MAX_OBJECT_PAYLOAD_LENGTH,
        );
        this.state = { kind: "done" };
        return { ...header, objectPayload };
      }
      case MessageType.StreamHeaderTrack:
        this.state = {
          kind: "track",
          header: await this.reader.read(decodeStreamHeaderTrack),
        };
        return this.readObject();
      case MessageType.StreamHeaderGroup:
        this.state = {
          kind: "group",
          header: await this.reader.read(decodeStreamHeaderGroup),
        };
        return this.readObject();
    }
    throw new Error(`unexpected message type: ${mt}`);
  }

  private async readObject(): Promise<ObjectMsg | null> {
    const state = this.state;
    if (state.kind === "init" || state.kind === "done") {
      return null;
    }
    if (await this.reader.atEof()) {
      this.state = { kind: "done" };
      return null;
    }
    const { header } = state;
    if (state.kind === "track") {
      const o = await this.reader.read(decodeStreamHeaderTrackObject);
      return {
        type: MessageType.StreamHeaderTrack,
        subscribeId: header.subscribeId,
        trackAlias: header.trackAlias,
        groupId: o.groupId,
        objectId: o.objectId,
        publisherPriority: header.publisherPriority,
        objectStatus: o.objectStatus ?? 0,
        objectPayload: o.objectPayload,
      };
    }
    const o = await this.reader.read(decodeStreamHeaderGroupObject);
    return {
      type: MessageType.StreamHeaderGroup,
      subscribeId: header.subscribeId,
      trackAlias: header.trackAlias,
      groupId: state.header.groupId,
      objectId: o.objectId,
      publisherPriority: header.publisherPriority,
      objectStatus: o.objectStatus ?? 0,
      objectPayload: o.objectPayload,
    };
  }
}
