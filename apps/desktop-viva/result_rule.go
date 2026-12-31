package main

// addFor opens the builder with a rule for a column: the empty one there is, or a new one.
func (b *filterBuilder) addFor(column string) {
	b.begin()
	rule := b.rules[len(b.rules)-1]
	if rule.Column != "" && (b.typed != "" || b.count > 0 || rule.complete() || rule.Column != column) {
		rule = b.add()
	}
	rule.Column = column
	b.focus = rule.number
}
