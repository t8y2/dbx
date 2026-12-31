// A stand-in for reservedWord of sql-formatter's regexFactory.js, which looks for hundreds
// of keywords at every token. QuickJS tries them one after the other, so most of the time
// went there. This one only asks the regular expression when a keyword begins with the
// word at that place; the matches are the same.
export const fastWords = (reservedWord) => (keywords, identChars) => {
  const regex = reservedWord(keywords, identChars);
  const starts = new Set(keywords.map((keyword) => /^\w*/.exec(keyword)[0].toUpperCase()));
  if (keywords.length === 0 || starts.has("")) return regex;
  return {
    lastIndex: 0,
    exec(input) {
      let end = this.lastIndex;
      let code = input.charCodeAt(end);
      while ((code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95 || (code >= 48 && code <= 57)) code = input.charCodeAt(++end);
      // Two letters beyond ASCII are the same as an S and a K when case does not count.
      if (code !== 0x17f && code !== 0x212a && !starts.has(input.slice(this.lastIndex, end).toUpperCase())) return null;
      regex.lastIndex = this.lastIndex;
      return regex.exec(input);
    },
  };
};
