import { fromBinary } from '@bufbuild/protobuf';
import { BinaryReader, WireType } from '@bufbuild/protobuf/wire';
import { AnySchema, anyUnpack } from '@bufbuild/protobuf/wkt';
import { FailureCodeSchema, FailureSchema, type Failure } from './gen/spitzli/cloud/v1/cloud_pb.js';

export function grpcFailure(details: Uint8Array, description?: string): Failure | undefined {
  try {
    // Field 3 of google.rpc.Status carries the repeated Any details.
    const reader = new BinaryReader(details);
    let hasStatusDetails = false;
    while (reader.pos < reader.len) {
      const [field, type] = reader.tag();
      if (field === 3 && type === WireType.LengthDelimited) {
        hasStatusDetails = true;
        const detail = anyUnpack(fromBinary(AnySchema, reader.bytes()), FailureSchema);
        if (detail) return detail;
      } else {
        reader.skip(type, field, 8);
      }
    }

    // Older SDK servers placed Failure directly in grpc-status-details-bin.
    // Its fields 1 and 2 have the same wire types as Status code and message.
    if (!hasStatusDetails && description !== undefined) {
      const legacy = fromBinary(FailureSchema, details);
      if (FailureCodeSchema.value[legacy.code]?.name === description) return legacy;
    }
  } catch {
    // Keep the original gRPC error if its structured payload is invalid.
  }
}
