package licence

import (
	"strings"
	"testing"
)

func TestDecodeLicenceText(t *testing.T) {
	cut := []byte("Copyright \xc3\xa9")
	cases := []struct {
		name string
		data []byte
		cut  bool
		want string
		ok   bool
	}{
		{"utf8", []byte("MIT License"), false, "MIT License", true},
		{"cut mid-rune", cut[:len(cut)-1], true, "Copyright ", true},
		{"latin-1", []byte("Copyright \xe9"), false, "Copyright é", true},
		{"utf8 bom", []byte("\xef\xbb\xbfMIT"), false, "MIT", true},
		{"utf16le", []byte{0xFF, 0xFE, 'M', 0, 'I', 0, 'T', 0}, false, "MIT", true},
		{"utf16be", []byte{0xFE, 0xFF, 0, 'M', 0, 'I', 0, 'T'}, false, "MIT", true},
		{"binary", []byte("PK\x03\x04\x00\x00"), false, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := decodeLicenceText(tc.data, tc.cut)
			if ok != tc.ok || got != tc.want {
				t.Fatalf("decodeLicenceText = %q, %v; want %q, %v", got, ok, tc.want, tc.ok)
			}
			if strings.ContainsRune(got, 0) {
				t.Fatalf("decoded text holds a NUL")
			}
		})
	}
}
