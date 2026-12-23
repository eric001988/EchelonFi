package envelope

import (
	"bytes"
	"encoding/hex"
	"testing"

	internalpb "echelonfi/gen/echelon/internalpb"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/descriptorpb"
)

func TestMarshalUnmarshalPreservesUnknownFields(t *testing.T) {
	orig := &internalpb.MessageEnvelope{
		MessageId:         "msg-123",
		ContentType:       "application/x-protobuf",
		SchemaFingerprint: "0123456789abcdef",
		FenceToken:        42,
		ProducedAtMs:      1730000000000,
		ProducerBuildSha:  "deadbeef",
		Caps:              []string{"fast_cancel", "dlq_route"},
		Payload:           []byte{1, 2, 3, 4},
	}

	raw, err := Marshal(orig)
	if err != nil {
		t.Fatalf("Marshal failed: %v", err)
	}

	// 追加未知字段 field 99 (string "future-cap")。
	var unknownField []byte
	unknownField = protowire.AppendTag(unknownField, 99, protowire.BytesType)
	unknownField = protowire.AppendString(unknownField, "future-cap")
	rawWithUnknown := append(append([]byte(nil), raw...), unknownField...)

	decoded, err := Unmarshal(rawWithUnknown)
	if err != nil {
		t.Fatalf("Unmarshal failed: %v", err)
	}
	if !HasUnknownFields(decoded) {
		t.Fatalf("expected unknown fields to be preserved")
	}
	if decoded.GetMessageId() != orig.GetMessageId() || decoded.GetFenceToken() != orig.GetFenceToken() {
		t.Fatalf("decoded envelope mismatch: got %+v", decoded)
	}

	roundTripped, err := Marshal(decoded)
	if err != nil {
		t.Fatalf("re-Marshal failed: %v", err)
	}
	reDecoded, err := Unmarshal(roundTripped)
	if err != nil {
		t.Fatalf("re-Unmarshal failed: %v", err)
	}
	if !HasUnknownFields(reDecoded) {
		t.Fatalf("unknown fields lost after re-marshal")
	}
	if !bytes.Equal(decoded.ProtoReflect().GetUnknown(), reDecoded.ProtoReflect().GetUnknown()) {
		t.Fatalf("unknown field bytes changed across round-trip")
	}
}

func TestSchemaFingerprintCanonicalization(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	intPtr := func(n int32) *int32 { return &n }

	fdA := &descriptorpb.FileDescriptorProto{
		Name:       strPtr("echelon/test/sample.proto"),
		Package:    strPtr("echelon.test"),
		Dependency: []string{"b.proto", "a.proto"},
		MessageType: []*descriptorpb.DescriptorProto{
			{
				Name: strPtr("Beta"),
				Field: []*descriptorpb.FieldDescriptorProto{
					{Name: strPtr("second"), Number: intPtr(2)},
					{Name: strPtr("first"), Number: intPtr(1)},
				},
			},
			{Name: strPtr("Alpha")},
		},
		SourceCodeInfo: &descriptorpb.SourceCodeInfo{
			Location: []*descriptorpb.SourceCodeInfo_Location{
				{LeadingComments: strPtr("some comment")},
			},
		},
	}

	fdB := &descriptorpb.FileDescriptorProto{
		Name:       strPtr("echelon/test/sample.proto"),
		Package:    strPtr("echelon.test"),
		Dependency: []string{"a.proto", "b.proto"},
		MessageType: []*descriptorpb.DescriptorProto{
			{Name: strPtr("Alpha")},
			{
				Name: strPtr("Beta"),
				Field: []*descriptorpb.FieldDescriptorProto{
					{Name: strPtr("first"), Number: intPtr(1)},
					{Name: strPtr("second"), Number: intPtr(2)},
				},
			},
		},
	}

	fpA, err := SchemaFingerprint(fdA)
	if err != nil {
		t.Fatalf("SchemaFingerprint(fdA) failed: %v", err)
	}
	fpB, err := SchemaFingerprint(fdB)
	if err != nil {
		t.Fatalf("SchemaFingerprint(fdB) failed: %v", err)
	}
	if fpA != fpB {
		t.Fatalf("canonical fingerprints differ: %s vs %s", fpA, fpB)
	}
	if len(fpA) != schemaFingerprintHexLen {
		t.Fatalf("fingerprint length = %d, want %d", len(fpA), schemaFingerprintHexLen)
	}
	if _, decErr := hex.DecodeString(fpA); decErr != nil {
		t.Fatalf("fingerprint is not valid hex: %q (%v)", fpA, decErr)
	}

	// 变更字段编号必须改变指纹。
	fdChanged, _ := proto.Clone(fdB).(*descriptorpb.FileDescriptorProto)
	fdChanged.MessageType[1].Field[1].Number = intPtr(3)
	fpChanged, err := SchemaFingerprint(fdChanged)
	if err != nil {
		t.Fatalf("SchemaFingerprint(fdChanged) failed: %v", err)
	}
	if fpChanged == fpA {
		t.Fatalf("expected fingerprint change after field number change")
	}

	// 对真实生成的 MessageEnvelope 计算指纹应稳定非空。
	realFP, err := MessageSchemaFingerprint(&internalpb.MessageEnvelope{})
	if err != nil {
		t.Fatalf("MessageSchemaFingerprint failed: %v", err)
	}
	if len(realFP) != schemaFingerprintHexLen {
		t.Fatalf("real fingerprint length = %d, want %d", len(realFP), schemaFingerprintHexLen)
	}
}
