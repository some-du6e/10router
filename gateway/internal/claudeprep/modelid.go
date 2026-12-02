package claudeprep

// ModelVersionKey is open-sse/providers/models/modelIdMatch.ts's
// modelVersionKey: every short version separator spelled as a dot, so
// "claude-opus-5-5" and "claude-opus-5.5" compare equal. In a run of digit
// groups joined by "-" or ".", a separator becomes a dot only while every
// group so far is a version part (1 digit, or 2 not starting with 0) and the
// last group isn't glued to a letter ("72b"). Dates and build numbers
// ("4-20250514", "2024-12-17") keep their spelling. Both ports are held to
// testdata/model_version_keys.json.
func ModelVersionKey(id string) string {
	b := []byte(id)
	out := make([]byte, 0, len(b))
	for i := 0; i < len(b); {
		if !isDigit(b[i]) {
			out = append(out, b[i])
			i++
			continue
		}
		// One run: digits, then (separator digits)+.
		var parts [][]byte
		var seps []byte
		j := i
		start := j
		for j < len(b) && isDigit(b[j]) {
			j++
		}
		parts = append(parts, b[start:j])
		for j+1 < len(b) && (b[j] == '-' || b[j] == '.') && isDigit(b[j+1]) {
			seps = append(seps, b[j])
			k := j + 1
			for k < len(b) && isDigit(b[k]) {
				k++
			}
			parts = append(parts, b[j+1:k])
			j = k
		}
		glued := j < len(b) && isLetter(b[j])
		out = append(out, parts[0]...)
		leading := isVersionPart(parts[0])
		for p := 1; p < len(parts); p++ {
			leading = leading && isVersionPart(parts[p]) && !(glued && p == len(parts)-1)
			if leading {
				out = append(out, '.')
			} else {
				out = append(out, seps[p-1])
			}
			out = append(out, parts[p]...)
		}
		i = j
	}
	return string(out)
}

// ModelIDsMatch is modelIdsMatch: the same model, give or take version separators.
func ModelIDsMatch(a, b string) bool {
	return a == b || ModelVersionKey(a) == ModelVersionKey(b)
}

func isDigit(c byte) bool  { return c >= '0' && c <= '9' }
func isLetter(c byte) bool { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') }

func isVersionPart(p []byte) bool {
	return len(p) == 1 || (len(p) == 2 && p[0] != '0')
}
