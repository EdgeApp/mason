package core

import (
	"errors"
	"reflect"
	"testing"
)

func TestFirstCharacterAlone(t *testing.T) {
	const family = "\U0001F468‍\U0001F469‍\U0001F467"
	for _, tc := range []struct {
		name, text string
		want       []string
	}{
		{"plain text", "Demo stripes", []string{"D", "emo stripes"}},
		{"one character", "D", []string{"D"}},
		{"empty", "", []string{""}},
		{"decomposed first letter", "éabc", []string{"é", "abc"}},
		{"only a decomposed letter", "é", []string{"é"}},
		{"decomposed later letter", "café 9", []string{"c", "afé 9"}},
		{"mark with no composed form", "q́abc", []string{"q́", "abc"}},
		{"flag", "\U0001F1FA\U0001F1F8abc", []string{"\U0001F1FA\U0001F1F8", "abc"}},
		{"ZWJ family", family + "abc", []string{family, "abc"}},
		{"keycap", "1️⃣abc", []string{"1️⃣", "abc"}},
		{"first letter NFC takes apart", "\u09dcabc", []string{"\u09dc", "abc"}},
		{"later letters NFC takes apart", "e\u0301\u0958\ufb2ae\u0301", []string{"\u00e9", "\u0958\ufb2a\u00e9"}},
		{"only a letter NFC takes apart", "\ufb2a", []string{"\ufb2a"}},
		{"double mark that joins its letter", "\u03b9\u0344abc", []string{"\u0390", "abc"}},
		{"first letter NFC replaces", "\u212babc", []string{"\u212b", "abc"}},
		{"later letters NFC replaces", "e\u0301\ufa19\ufa1b\u2126e\u0301", []string{"\u00e9", "\ufa19\ufa1b\u2126\u00e9"}},
		{"letter NFC replaces, with a mark that joins it", "\u2126\u0301e\u0301", []string{"\u038f", "\u00e9"}},
		{"letter NFC replaces, with a mark that does not join it", "\u2126\u0323abc", []string{"\u2126\u0323", "abc"}},
		{"already composed", "été", []string{"é", "té"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := FirstCharacterAlone(tc.text); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("FirstCharacterAlone(%+q) = %+q, want %+q", tc.text, got, tc.want)
			}
		})
	}
}

func TestTypeParts(t *testing.T) {
	refused := errors.New("refused")
	for _, tc := range []struct {
		name              string
		parts             []string
		firstErr, restErr error
		wantCalls         []string
		wantTyped         bool
		wantErr           error
	}{
		{"both parts in order", []string{"D", "emo"}, nil, nil, []string{"first D", "rest emo"}, true, nil},
		{"one part", []string{"D"}, nil, refused, []string{"first D"}, true, nil},
		{"first refused", []string{"D", "emo"}, refused, nil, []string{"first D"}, false, refused},
		{"rest refused", []string{"D", "emo"}, nil, refused, []string{"first D", "rest emo"}, true, refused},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls []string
			record := func(route string, err error) func(string) error {
				return func(text string) error {
					calls = append(calls, route+" "+text)
					return err
				}
			}
			typed, err := TypeParts(tc.parts, record("first", tc.firstErr), record("rest", tc.restErr))
			if typed != tc.wantTyped || !errors.Is(err, tc.wantErr) {
				t.Errorf("typed %v, err %v; want %v, %v", typed, err, tc.wantTyped, tc.wantErr)
			}
			if partly := tc.wantTyped && tc.wantErr != nil; errors.Is(err, ErrPartlyTyped) != partly {
				t.Errorf("err %v; wraps ErrPartlyTyped = %v, want %v", err, !partly, partly)
			}
			if !reflect.DeepEqual(calls, tc.wantCalls) {
				t.Errorf("calls %q, want %q", calls, tc.wantCalls)
			}
		})
	}
}
