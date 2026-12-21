// Package envelope 定义零业务版本号的异步消息信封编解码与规范化 Schema 指纹计算。
// 严禁 DiscardUnknown 后回写残缺消息。
package envelope

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"sort"

	internalpb "echelonfi/gen/echelon/internalpb"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
)

const schemaFingerprintHexLen = 16

var (
	// ErrNilEnvelope 表示序列化时传入了空的 MessageEnvelope。
	ErrNilEnvelope = errors.New("message envelope is nil")
	// ErrNoFileDescriptors 表示计算 SchemaFingerprint 时未提供任何 FileDescriptorProto。
	ErrNoFileDescriptors = errors.New("no file descriptors provided")
)

// Envelope 为业务层可读的异步消息信封视图（零业务版本号）。
type Envelope struct {
	MessageID         string
	ContentType       string
	SchemaFingerprint string
	FenceToken        uint64
	ProducedAtMs      int64
	ProducerBuildSHA  string
	Caps              []string
	Payload           []byte
}

// Marshal 使用确定性编码序列化 MessageEnvelope，并完整保留未知字段。
func Marshal(msg *internalpb.MessageEnvelope) ([]byte, error) {
	if msg == nil {
		return nil, ErrNilEnvelope
	}
	data, err := (proto.MarshalOptions{Deterministic: true}).Marshal(msg)
	if err != nil {
		return nil, fmt.Errorf("marshal message envelope: %w", err)
	}
	return data, nil
}

// Unmarshal 反序列化 MessageEnvelope，严格禁止 DiscardUnknown 以确保未知字段零损失保留。
func Unmarshal(data []byte) (*internalpb.MessageEnvelope, error) {
	msg := &internalpb.MessageEnvelope{}
	if err := (proto.UnmarshalOptions{DiscardUnknown: false}).Unmarshal(data, msg); err != nil {
		return nil, fmt.Errorf("unmarshal message envelope: %w", err)
	}
	return msg, nil
}

// HasUnknownFields 检测反序列化后的信封是否携带当前二进制未识别的未知字段。
// 生产中继与消费端可据此阻止截断回写。
func HasUnknownFields(msg *internalpb.MessageEnvelope) bool {
	if msg == nil {
		return false
	}
	return len(msg.ProtoReflect().GetUnknown()) > 0
}

// FromProto 将 protobuf MessageEnvelope 映射为值结构体快照。
func FromProto(msg *internalpb.MessageEnvelope) Envelope {
	if msg == nil {
		return Envelope{}
	}
	caps := make([]string, len(msg.GetCaps()))
	copy(caps, msg.GetCaps())
	payload := make([]byte, len(msg.GetPayload()))
	copy(payload, msg.GetPayload())
	return Envelope{
		MessageID:         msg.GetMessageId(),
		ContentType:       msg.GetContentType(),
		SchemaFingerprint: msg.GetSchemaFingerprint(),
		FenceToken:        msg.GetFenceToken(),
		ProducedAtMs:      msg.GetProducedAtMs(),
		ProducerBuildSHA:  msg.GetProducerBuildSha(),
		Caps:              caps,
		Payload:           payload,
	}
}

// ToProto 将值结构体转换为 protobuf MessageEnvelope。
func (e Envelope) ToProto() *internalpb.MessageEnvelope {
	caps := make([]string, len(e.Caps))
	copy(caps, e.Caps)
	payload := make([]byte, len(e.Payload))
	copy(payload, e.Payload)
	return &internalpb.MessageEnvelope{
		MessageId:         e.MessageID,
		ContentType:       e.ContentType,
		SchemaFingerprint: e.SchemaFingerprint,
		FenceToken:        e.FenceToken,
		ProducedAtMs:      e.ProducedAtMs,
		ProducerBuildSha:  e.ProducerBuildSHA,
		Caps:              caps,
		Payload:           payload,
	}
}

// MessageSchemaFingerprint 计算任意 proto 消息所属文件的规范化 SHA-256[:16] hex 指纹。
func MessageSchemaFingerprint(msg proto.Message) (string, error) {
	if msg == nil {
		return "", ErrNilEnvelope
	}
	return FileSchemaFingerprint(msg.ProtoReflect().Descriptor().ParentFile())
}

// FileSchemaFingerprint 将 FileDescriptor 转为规范化 FileDescriptorProto 后计算 SHA-256[:16] hex 指纹。
func FileSchemaFingerprint(fd protoreflect.FileDescriptor) (string, error) {
	if fd == nil {
		return "", ErrNoFileDescriptors
	}
	return SchemaFingerprint(protodesc.ToFileDescriptorProto(fd))
}

// SchemaFingerprint 对一个或多个 FileDescriptorProto 去注释并递归排序规范化，
// 使用确定性 protobuf 编码计算 SHA-256 前 16 位小写 hex 指纹。
func SchemaFingerprint(fds ...*descriptorpb.FileDescriptorProto) (string, error) {
	if len(fds) == 0 {
		return "", ErrNoFileDescriptors
	}
	set := &descriptorpb.FileDescriptorSet{
		File: make([]*descriptorpb.FileDescriptorProto, 0, len(fds)),
	}
	for _, fd := range fds {
		if fd == nil {
			continue
		}
		cloned, ok := proto.Clone(fd).(*descriptorpb.FileDescriptorProto)
		if !ok {
			return "", errors.New("clone FileDescriptorProto failed")
		}
		normalizeFileDescriptor(cloned)
		set.File = append(set.File, cloned)
	}
	if len(set.File) == 0 {
		return "", ErrNoFileDescriptors
	}
	sort.Slice(set.File, func(i, j int) bool {
		return set.File[i].GetName() < set.File[j].GetName()
	})

	raw, err := (proto.MarshalOptions{Deterministic: true}).Marshal(set)
	if err != nil {
		return "", fmt.Errorf("marshal canonical FileDescriptorSet: %w", err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:schemaFingerprintHexLen/2]), nil
}

func normalizeFileDescriptor(fd *descriptorpb.FileDescriptorProto) {
	// 彻底移除注释与源码位置信息。
	fd.SourceCodeInfo = nil

	// 排序 Dependency 并同步重映射 PublicDependency / WeakDependency 下标。
	if len(fd.Dependency) > 1 {
		publicSet := make(map[string]bool, len(fd.PublicDependency))
		for _, idx := range fd.PublicDependency {
			if idx >= 0 && int(idx) < len(fd.Dependency) {
				publicSet[fd.Dependency[idx]] = true
			}
		}
		weakSet := make(map[string]bool, len(fd.WeakDependency))
		for _, idx := range fd.WeakDependency {
			if idx >= 0 && int(idx) < len(fd.Dependency) {
				weakSet[fd.Dependency[idx]] = true
			}
		}
		slices.Sort(fd.Dependency)
		fd.PublicDependency = fd.PublicDependency[:0]
		fd.WeakDependency = fd.WeakDependency[:0]
		for i, dep := range fd.Dependency {
			if publicSet[dep] {
				fd.PublicDependency = append(fd.PublicDependency, int32(i))
			}
			if weakSet[dep] {
				fd.WeakDependency = append(fd.WeakDependency, int32(i))
			}
		}
	}

	sortMessages(fd.MessageType)
	sortEnums(fd.EnumType)
	sortFields(fd.Extension)
	sortServices(fd.Service)
}

func sortMessages(msgs []*descriptorpb.DescriptorProto) {
	for _, m := range msgs {
		sortFields(m.Field)
		sortFields(m.Extension)
		sortMessages(m.NestedType)
		sortEnums(m.EnumType)
		slices.Sort(m.ReservedName)
		sort.Slice(m.ReservedRange, func(i, j int) bool {
			if m.ReservedRange[i].GetStart() != m.ReservedRange[j].GetStart() {
				return m.ReservedRange[i].GetStart() < m.ReservedRange[j].GetStart()
			}
			return m.ReservedRange[i].GetEnd() < m.ReservedRange[j].GetEnd()
		})
		sort.Slice(m.ExtensionRange, func(i, j int) bool {
			if m.ExtensionRange[i].GetStart() != m.ExtensionRange[j].GetStart() {
				return m.ExtensionRange[i].GetStart() < m.ExtensionRange[j].GetStart()
			}
			return m.ExtensionRange[i].GetEnd() < m.ExtensionRange[j].GetEnd()
		})
	}
	sort.Slice(msgs, func(i, j int) bool {
		return msgs[i].GetName() < msgs[j].GetName()
	})
}

func sortFields(fields []*descriptorpb.FieldDescriptorProto) {
	sort.Slice(fields, func(i, j int) bool {
		if fields[i].GetNumber() != fields[j].GetNumber() {
			return fields[i].GetNumber() < fields[j].GetNumber()
		}
		return fields[i].GetName() < fields[j].GetName()
	})
}

func sortEnums(enums []*descriptorpb.EnumDescriptorProto) {
	for _, e := range enums {
		sort.Slice(e.Value, func(i, j int) bool {
			if e.Value[i].GetNumber() != e.Value[j].GetNumber() {
				return e.Value[i].GetNumber() < e.Value[j].GetNumber()
			}
			return e.Value[i].GetName() < e.Value[j].GetName()
		})
		slices.Sort(e.ReservedName)
		sort.Slice(e.ReservedRange, func(i, j int) bool {
			if e.ReservedRange[i].GetStart() != e.ReservedRange[j].GetStart() {
				return e.ReservedRange[i].GetStart() < e.ReservedRange[j].GetStart()
			}
			return e.ReservedRange[i].GetEnd() < e.ReservedRange[j].GetEnd()
		})
	}
	sort.Slice(enums, func(i, j int) bool {
		return enums[i].GetName() < enums[j].GetName()
	})
}

func sortServices(services []*descriptorpb.ServiceDescriptorProto) {
	for _, svc := range services {
		sort.Slice(svc.Method, func(i, j int) bool {
			return svc.Method[i].GetName() < svc.Method[j].GetName()
		})
	}
	sort.Slice(services, func(i, j int) bool {
		return services[i].GetName() < services[j].GetName()
	})
}
