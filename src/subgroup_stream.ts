import { TruncatedError } from "./wire/buffer";
import type { StreamReader } from "./stream_reader";
import type { varint } from "./wire/vi64";
import { SessionErrorCode, WireError } from "./wire/errors";
import { SubgroupIdMode, readSubgroupObject } from "./wire/objects";
import type { SubgroupHeader, WireObject } from "./wire/objects";

export interface SubgroupObject extends WireObject {
  subgroupId: varint;
}

// Reads the objects of a subgroup stream after its header (§11.3).
export class SubgroupStream {
  readonly header: SubgroupHeader;
  private reader: StreamReader;
  private prevObjectId?: varint;
  private subgroupId?: varint;

  constructor(reader: StreamReader, header: SubgroupHeader) {
    this.reader = reader;
    this.header = header;
    if (header.subgroupIdMode === SubgroupIdMode.Zero) {
      this.subgroupId = 0;
    } else if (header.subgroupIdMode === SubgroupIdMode.Present) {
      this.subgroupId = header.subgroupId;
    }
  }

  // Returns null on FIN at an object boundary. Throws TRUNCATED_OBJECT on FIN
  // inside an object and rethrows the transport error on reset.
  async next(): Promise<SubgroupObject | null> {
    if (await this.reader.atEof()) {
      return null;
    }
    let o: WireObject;
    try {
      o = await this.reader.read((r) =>
        readSubgroupObject(r, this.header.hasProperties, this.prevObjectId),
      );
    } catch (e) {
      if (e instanceof TruncatedError) {
        throw new WireError(
          SessionErrorCode.TruncatedObject,
          "subgroup stream ended inside an object",
          { cause: e },
        );
      }
      throw e;
    }
    this.prevObjectId = o.objectId;
    this.subgroupId ??= o.objectId;
    return { ...o, subgroupId: this.subgroupId };
  }
}
