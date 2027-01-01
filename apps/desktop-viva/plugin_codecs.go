package main

import (
	"encoding/base64"
	"strings"
)

// The kinds of values that plugins decode, as the core and the manifests call them.
const (
	redisSurface = "redis"
	sqlSurface   = "sql"
)

var codecKinds = map[string]string{redisSurface: "redis-value-codec-v1", sqlSurface: "sql-value-codec-v1"}

// mostPluginValue is the largest value that goes to a plugin.
const mostPluginValue = 2 << 20

// pluginCodec is a decoder of a plugin.
type pluginCodec struct{ plugin, id, label string }

const pluginCodecPrefix = "plugin "

func (c pluginCodec) key() string { return pluginCodecPrefix + c.plugin + " " + c.id }

// codecs are the decoders that are installed for a kind of value.
func (s *pluginStore) codecs(surface string) []pluginCodec {
	var found []pluginCodec
	for _, plugin := range s.installed {
		if !plugin.Compatibility.Compatible || plugin.Manifest.Entrypoints.Backend == nil {
			continue
		}
		for _, capability := range plugin.Manifest.Capabilities {
			if capability.Kind == codecKinds[surface] {
				found = append(found, pluginCodec{plugin.Manifest.ID, capability.ID, plugin.Manifest.Name + " · " + capability.Label})
			}
		}
	}
	return found
}

// decodedValue is what a plugin made of a value.
type decodedValue struct {
	Text string `json:"text"`
	JSON bool   `json:"json"`
}

// decodeValue has a plugin decode a value. key is that of a codec.
func (core *coreSession) decodeValue(surface, key string, data []byte, context any) (decodedValue, error) {
	plugin, codec, _ := strings.Cut(strings.TrimPrefix(key, pluginCodecPrefix), " ")
	var decoded decodedValue
	err := core.call("plugins.decode", map[string]any{
		"surface": surface, "plugin": plugin, "codec": codec, "data": base64.StdEncoding.EncodeToString(data), "context": context,
	}, &decoded)
	return decoded, err
}
