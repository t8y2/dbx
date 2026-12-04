package com.dbx.agent.db2;

import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.Charset;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CharsetEncoder;
import java.nio.charset.CoderResult;
import java.nio.charset.spi.CharsetProvider;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;

/**
 * Registers an {@code Cp836} charset for DB2 for z/OS connections.
 *
 * <p>z/OS subsystems report CCSID 836 (simplified Chinese EBCDIC). The JCC driver
 * resolves that CCSID through {@code Charset.forName("Cp836")} while building a
 * byte-to-char converter, and the JRE ships no 836 mapping, so every such call
 * throws {@link java.nio.charset.UnsupportedCharsetException}. The failure is not
 * limited to character data: it also breaks DATE, TIME and TIMESTAMP columns,
 * because the driver routes those through the same converter. Rows that carry
 * dates therefore fail with {@code Cp836} even when the query selects no text.
 *
 * <p>The single-byte range of 836 matches IBM037 for the printable ASCII
 * characters that dates, times and numbers use, so this provider maps through
 * IBM037. Multi-byte EBCDIC sequences are not decoded here; text columns on z/OS
 * arrive already converted by the server and never reach this decoder. Any byte
 * that cannot be mapped degrades to the replacement character instead of
 * aborting the whole result set.
 *
 * <p>This decoder is therefore single-byte only: every input byte yields one
 * output char. A genuine multi-byte 836 sequence (a shift-out byte, two
 * payload bytes, a shift-in byte) becomes four chars, two of which are the
 * SO/SI control characters rather than CJK text. That is intentional for the
 * date/time path above, but it means this class must not be used to decode an
 * EBCDIC 836 text field directly. Doing so needs a real 836 mapping table.
 */
public final class Cp836CharsetProvider extends CharsetProvider {

    private static final String CANONICAL = "Cp836";
    private static final List<String> ALIASES = List.of("IBM836", "IBM-836", "x-IBM836", "836");
    private static final List<Charset> CHARSETS = Collections.singletonList(new Cp836());

    @Override
    public Charset charsetForName(String charsetName) {
        if (charsetName == null) {
            return null;
        }
        String normalized = charsetName.trim().toUpperCase(Locale.ROOT);
        if (normalized.equals(CANONICAL.toUpperCase(Locale.ROOT))) {
            return new Cp836();
        }
        for (String alias : ALIASES) {
            if (alias.toUpperCase(Locale.ROOT).equals(normalized)) {
                return new Cp836();
            }
        }
        return null;
    }

    @Override
    public Iterator<Charset> charsets() {
        return CHARSETS.iterator();
    }

    /** EBCDIC 836 facade backed by the IBM037 single-byte table. */
    static final class Cp836 extends Charset {

        private static final Charset SINGLE_BYTE = Charset.forName("IBM037");

        Cp836() {
            super(CANONICAL, ALIASES.toArray(new String[0]));
        }

        @Override
        public boolean contains(Charset cs) {
            return cs instanceof Cp836;
        }

        @Override
        public CharsetDecoder newDecoder() {
            return new Decoder(this, SINGLE_BYTE);
        }

        @Override
        public CharsetEncoder newEncoder() {
            return new Encoder(this, SINGLE_BYTE);
        }
    }

    private static final class Decoder extends CharsetDecoder {

        private static final char REPLACEMENT = '\uFFFD';
        private final Charset singleByte;

        Decoder(Charset owner, Charset singleByte) {
            super(owner, 1.0f, 1.0f);
            this.singleByte = singleByte;
        }

        @Override
        protected CoderResult decodeLoop(ByteBuffer in, CharBuffer out) {
            byte[] one = new byte[1];
            while (in.hasRemaining()) {
                if (!out.hasRemaining()) {
                    return CoderResult.OVERFLOW;
                }
                one[0] = in.get();
                String decoded = new String(one, singleByte);
                out.put(decoded.isEmpty() ? REPLACEMENT : decoded.charAt(0));
            }
            return CoderResult.UNDERFLOW;
        }
    }

    private static final class Encoder extends CharsetEncoder {

        private final Charset singleByte;

        Encoder(Charset owner, Charset singleByte) {
            super(owner, 1.0f, 1.0f);
            this.singleByte = singleByte;
        }

        @Override
        protected CoderResult encodeLoop(CharBuffer in, ByteBuffer out) {
            while (in.hasRemaining()) {
                if (!out.hasRemaining()) {
                    return CoderResult.OVERFLOW;
                }
                char ch = in.get();
                byte[] encoded = String.valueOf(ch).getBytes(singleByte);
                if (encoded.length != 1) {
                    return CoderResult.unmappableForLength(1);
                }
                out.put(encoded[0]);
            }
            return CoderResult.UNDERFLOW;
        }
    }
}
