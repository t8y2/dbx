package com.dbx.agent.db2;

import org.junit.jupiter.api.Test;

import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.Charset;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CoderResult;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * DB2 for z/OS reports CCSID 836 and the JRE has no mapping for it, so the JCC
 * driver throws {@link java.nio.charset.UnsupportedCharsetException} while
 * building a byte-to-char converter. That converter is also used for DATE, TIME
 * and TIMESTAMP columns, so rows carrying dates fail even when the query selects
 * no text. {@link Cp836CharsetProvider} fills the gap.
 */
class Cp836CharsetProviderTest {

    @Test
    void registersEveryAliasTheDriverMayUse() {
        Cp836CharsetProvider provider = new Cp836CharsetProvider();
        for (String name : new String[]{"Cp836", "cp836", "CP836", "IBM836", "IBM-836", "x-IBM836", "836", "  Cp836  "}) {
            Charset resolved = provider.charsetForName(name);
            assertNotNull(resolved, "alias not resolved: " + name);
            assertEquals("Cp836", resolved.name());
        }
        assertTrue(provider.charsets().hasNext(), "provider must expose at least one charset");
    }

    @Test
    void ignoresNamesItDoesNotOwn() {
        Cp836CharsetProvider provider = new Cp836CharsetProvider();
        assertEquals(null, provider.charsetForName("UTF-8"));
        assertEquals(null, provider.charsetForName(null));
    }

    @Test
    void decodesTheAsciiRangeDatesAndTimesUse() throws Exception {
        Charset charset = new Cp836CharsetProvider().charsetForName("Cp836");
        // z/OS returns dates as digits and separators, which live in the single-byte
        // EBCDIC range shared with IBM037.
        byte[] ebcdic = "2025-10-20 05:46:18".getBytes(Charset.forName("IBM037"));
        String decoded = new String(ebcdic, charset);
        assertEquals("2025-10-20 05:46:18", decoded);
    }

    @Test
    void neverAbortsOnUnmappableBytes() throws Exception {
        Charset charset = new Cp836CharsetProvider().charsetForName("Cp836");
        // Multi-byte EBCDIC sequences are outside this table. The decoder must emit
        // replacement characters instead of throwing, so one odd byte cannot fail
        // an entire result set.
        byte[] bytes = new byte[]{0x00, 0x40, 0x7F, (byte) 0xFF};
        CharBuffer out = CharBuffer.allocate(16);
        CharsetDecoder decoder = charset.newDecoder();
        CoderResult result = decoder.decode(ByteBuffer.wrap(bytes), out, true);
        assertTrue(result.isUnderflow(), "decoder must consume the whole buffer");
        out.flip();
        assertEquals(4, out.remaining(), "one char per byte");
    }

    @Test
    void roundTripsAsciiThroughEncoder() throws Exception {
        Charset charset = new Cp836CharsetProvider().charsetForName("Cp836");
        String text = "2025-10-20";
        ByteBuffer encoded = charset.newEncoder().encode(CharBuffer.wrap(text));
        byte[] bytes = new byte[encoded.remaining()];
        encoded.get(bytes);
        assertEquals(text, new String(bytes, charset));
    }
}
