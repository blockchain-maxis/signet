package bundle

// The canonical form of a version 2 bundle (#1194), the one its bundleHash
// is the sha256 of. It is defined over the parsed document, so any language
// can reproduce it; sandbox/protocol/check-bundle-hash.mjs does, in Node:
//
//   - The input is UTF-8 JSON. Duplicate object keys and unpaired surrogate
//     escapes are refused.
//   - Object keys are sorted by code point (for UTF-8, the same as byte
//     order). The top-level bundleHash is left out.
//   - There is no insignificant whitespace.
//   - Strings escape only `"`, `\` and the controls below U+0020, as
//     JSON.stringify does: \b \f \n \r \t, else \u00xx in lowercase hex.
//     Nothing else is escaped: not <, > and &, and not U+2028 or U+2029.
//   - Numbers are written exactly as they appear in the input, so a u64
//     such as 18446744073709551615 is never rounded through a float.
//
// encoding/json cannot produce this: it escapes <, > and &, and U+2028 and
// U+2029 even with SetEscapeHTML(false), and decodes numbers to float64
// unless asked not to. So the document is parsed and written here.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strconv"
	"unicode/utf16"
	"unicode/utf8"
)

type jsonKind int

const (
	jsonObject jsonKind = iota
	jsonArray
	jsonString
	jsonNumber
	jsonLiteral // true, false, null
)

type jsonMember struct {
	key   string
	value *jsonValue
}

type jsonValue struct {
	kind    jsonKind
	text    string // string value, number literal, or literal word
	members []jsonMember
	items   []*jsonValue
}

type jsonParser struct {
	in  []byte
	pos int
}

func (p *jsonParser) fail(format string, args ...any) error {
	return fmt.Errorf("invalid JSON at byte %d: %s", p.pos, fmt.Sprintf(format, args...))
}

func (p *jsonParser) space() {
	for p.pos < len(p.in) {
		switch p.in[p.pos] {
		case ' ', '\t', '\n', '\r':
			p.pos++
		default:
			return
		}
	}
}

func (p *jsonParser) value(depth int) (*jsonValue, error) {
	if depth > 512 {
		return nil, p.fail("nested too deeply")
	}
	p.space()
	if p.pos >= len(p.in) {
		return nil, p.fail("unexpected end of input")
	}
	switch c := p.in[p.pos]; {
	case c == '{':
		return p.object(depth)
	case c == '[':
		return p.array(depth)
	case c == '"':
		s, err := p.str()
		if err != nil {
			return nil, err
		}
		return &jsonValue{kind: jsonString, text: s}, nil
	case c == '-' || (c >= '0' && c <= '9'):
		return p.number()
	default:
		for _, word := range []string{"true", "false", "null"} {
			if bytes.HasPrefix(p.in[p.pos:], []byte(word)) {
				p.pos += len(word)
				return &jsonValue{kind: jsonLiteral, text: word}, nil
			}
		}
		return nil, p.fail("unexpected character %q", c)
	}
}

func (p *jsonParser) object(depth int) (*jsonValue, error) {
	p.pos++ // {
	v := &jsonValue{kind: jsonObject}
	seen := map[string]bool{}
	p.space()
	if p.pos < len(p.in) && p.in[p.pos] == '}' {
		p.pos++
		return v, nil
	}
	for {
		p.space()
		if p.pos >= len(p.in) || p.in[p.pos] != '"' {
			return nil, p.fail("expected an object key")
		}
		key, err := p.str()
		if err != nil {
			return nil, err
		}
		if seen[key] {
			return nil, p.fail("duplicate key %q", key)
		}
		seen[key] = true
		p.space()
		if p.pos >= len(p.in) || p.in[p.pos] != ':' {
			return nil, p.fail("expected ':'")
		}
		p.pos++
		member, err := p.value(depth + 1)
		if err != nil {
			return nil, err
		}
		v.members = append(v.members, jsonMember{key, member})
		p.space()
		if p.pos < len(p.in) && p.in[p.pos] == ',' {
			p.pos++
			continue
		}
		if p.pos < len(p.in) && p.in[p.pos] == '}' {
			p.pos++
			return v, nil
		}
		return nil, p.fail("expected ',' or '}'")
	}
}

func (p *jsonParser) array(depth int) (*jsonValue, error) {
	p.pos++ // [
	v := &jsonValue{kind: jsonArray}
	p.space()
	if p.pos < len(p.in) && p.in[p.pos] == ']' {
		p.pos++
		return v, nil
	}
	for {
		item, err := p.value(depth + 1)
		if err != nil {
			return nil, err
		}
		v.items = append(v.items, item)
		p.space()
		if p.pos < len(p.in) && p.in[p.pos] == ',' {
			p.pos++
			continue
		}
		if p.pos < len(p.in) && p.in[p.pos] == ']' {
			p.pos++
			return v, nil
		}
		return nil, p.fail("expected ',' or ']'")
	}
}

func (p *jsonParser) hex4() (rune, error) {
	if p.pos+4 > len(p.in) {
		return 0, p.fail("short \\u escape")
	}
	n, err := strconv.ParseUint(string(p.in[p.pos:p.pos+4]), 16, 16)
	if err != nil {
		return 0, p.fail("bad \\u escape")
	}
	p.pos += 4
	return rune(n), nil
}

func (p *jsonParser) str() (string, error) {
	p.pos++ // opening quote
	var out []byte
	for {
		if p.pos >= len(p.in) {
			return "", p.fail("unterminated string")
		}
		c := p.in[p.pos]
		switch {
		case c == '"':
			p.pos++
			return string(out), nil
		case c < 0x20:
			return "", p.fail("control character in string")
		case c != '\\':
			out = append(out, c)
			p.pos++
			continue
		}
		p.pos++ // backslash
		if p.pos >= len(p.in) {
			return "", p.fail("unterminated escape")
		}
		e := p.in[p.pos]
		p.pos++
		switch e {
		case '"', '\\', '/':
			out = append(out, e)
		case 'b':
			out = append(out, '\b')
		case 'f':
			out = append(out, '\f')
		case 'n':
			out = append(out, '\n')
		case 'r':
			out = append(out, '\r')
		case 't':
			out = append(out, '\t')
		case 'u':
			r, err := p.hex4()
			if err != nil {
				return "", err
			}
			if utf16.IsSurrogate(r) {
				if r >= 0xdc00 || !bytes.HasPrefix(p.in[p.pos:], []byte(`\u`)) {
					return "", p.fail("unpaired surrogate")
				}
				p.pos += 2
				low, err := p.hex4()
				if err != nil {
					return "", err
				}
				r = utf16.DecodeRune(r, low)
				if r == utf8.RuneError {
					return "", p.fail("unpaired surrogate")
				}
			}
			out = utf8.AppendRune(out, r)
		default:
			return "", p.fail("bad escape \\%c", e)
		}
	}
}

func (p *jsonParser) number() (*jsonValue, error) {
	start := p.pos
	digits := func() int {
		n := 0
		for p.pos < len(p.in) && p.in[p.pos] >= '0' && p.in[p.pos] <= '9' {
			p.pos++
			n++
		}
		return n
	}
	if p.in[p.pos] == '-' {
		p.pos++
	}
	if p.pos < len(p.in) && p.in[p.pos] == '0' {
		p.pos++
	} else if digits() == 0 {
		return nil, p.fail("bad number")
	}
	if p.pos < len(p.in) && p.in[p.pos] == '.' {
		p.pos++
		if digits() == 0 {
			return nil, p.fail("bad number")
		}
	}
	if p.pos < len(p.in) && (p.in[p.pos] == 'e' || p.in[p.pos] == 'E') {
		p.pos++
		if p.pos < len(p.in) && (p.in[p.pos] == '+' || p.in[p.pos] == '-') {
			p.pos++
		}
		if digits() == 0 {
			return nil, p.fail("bad number")
		}
	}
	return &jsonValue{kind: jsonNumber, text: string(p.in[start:p.pos])}, nil
}

func writeString(out *bytes.Buffer, s string) {
	out.WriteByte('"')
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '"':
			out.WriteString(`\"`)
		case c == '\\':
			out.WriteString(`\\`)
		case c == '\b':
			out.WriteString(`\b`)
		case c == '\f':
			out.WriteString(`\f`)
		case c == '\n':
			out.WriteString(`\n`)
		case c == '\r':
			out.WriteString(`\r`)
		case c == '\t':
			out.WriteString(`\t`)
		case c < 0x20:
			fmt.Fprintf(out, `\u%04x`, c)
		default:
			out.WriteByte(c)
		}
	}
	out.WriteByte('"')
}

func writeCanonical(out *bytes.Buffer, v *jsonValue, top bool) {
	switch v.kind {
	case jsonObject:
		members := make([]jsonMember, 0, len(v.members))
		for _, m := range v.members {
			if top && m.key == "bundleHash" {
				continue
			}
			members = append(members, m)
		}
		// Byte order of UTF-8 is code point order.
		sort.Slice(members, func(i, j int) bool { return members[i].key < members[j].key })
		out.WriteByte('{')
		for i, m := range members {
			if i > 0 {
				out.WriteByte(',')
			}
			writeString(out, m.key)
			out.WriteByte(':')
			writeCanonical(out, m.value, false)
		}
		out.WriteByte('}')
	case jsonArray:
		out.WriteByte('[')
		for i, item := range v.items {
			if i > 0 {
				out.WriteByte(',')
			}
			writeCanonical(out, item, false)
		}
		out.WriteByte(']')
	case jsonString:
		writeString(out, v.text)
	default:
		out.WriteString(v.text)
	}
}

// CanonicalDocument is a version 2 bundle document's canonical form,
// without its bundleHash.
func CanonicalDocument(doc []byte) ([]byte, error) {
	if !utf8.Valid(doc) {
		return nil, fmt.Errorf("invalid JSON: not UTF-8")
	}
	p := &jsonParser{in: doc}
	v, err := p.value(0)
	if err != nil {
		return nil, err
	}
	p.space()
	if p.pos != len(doc) {
		return nil, p.fail("trailing data")
	}
	if v.kind != jsonObject {
		return nil, fmt.Errorf("invalid bundle: not a JSON object")
	}
	var out bytes.Buffer
	writeCanonical(&out, v, true)
	return out.Bytes(), nil
}

// HashDocument is the bundleHash of a version 2 bundle document: the
// sha256 of its canonical form.
func HashDocument(doc []byte) (string, error) {
	canonical, err := CanonicalDocument(doc)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:]), nil
}
