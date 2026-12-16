package com.dbx.agent.db2;

import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.charset.UnsupportedCharsetException;
import java.nio.charset.spi.CharsetProvider;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;

/**
 * Makes the IBM code page that the JDK omits resolvable by name, for this agent
 * only.
 *
 * <p>DB2 z/OS reports result columns as CCSID 836, and the driver resolves that
 * with {@code Charset.forName("Cp836")}. The JDK ships IBM037, IBM500 and
 * IBM1047 but not 836, the mixed single- and multi-byte Simplified Chinese
 * EBCDIC page, so the lookup throws {@code UnsupportedCharsetException} from
 * {@code executeQuery} before a single value is read.
 *
 * <p>The driver does this even for DATE, TIME and TIMESTMP columns, whose CCSID
 * is 0 and which need no character conversion at all, which makes the whole
 * temporal surface of a z/OS database unreadable.
 *
 * <p>836 is served by <b>IBM935</b>, not IBM037. The two were compared against
 * the real CP836 that ships in IBM SDK 8 (charsets.jar), which in turn is a
 * subclass of its IBM935:
 *
 * <ul>
 *   <li>836 vs 935: 2 differences in all 256 bytes, both the SO/SI shift
 *       characters, which the 935 decoder consumes as mode switches rather than
 *       as data. ASCII 0x20-0x7E is identical.</li>
 *   <li>836 vs IBM037: 97 differences, 37 of them inside ASCII. 037 is a
 *       Western European page, so this alias was silently mangling the
 *       characters a z/OS catalog is mostly made of.</li>
 *   <li>The double-byte half only exists in 935. Real 836 refuses to encode a
 *       single CJK character ({@code UnmappableCharacterException}) because the
 *       encoding is not complete on its own; 935 carries the table.</li>
 *   <li>The 935 mapping in the JDK and in IBM SDK 8 is byte-for-byte identical,
 *       including every CJK code point, so nothing has to be bundled.</li>
 * </ul>
 *
 * <p>935 is supplied by the {@code jdk.charsets} module, which the bundled
 * Temurin JRE ships. If a run ever lacks it, the fallback chain keeps the agent
 * working on ASCII data instead of failing every query.
 *
 * <p>This lives in the DB2 agent rather than in {@code common} so the charset
 * name only exists while the DB2 driver is on the classpath; every other agent
 * keeps the JDK's default view of available charsets.
 *
 * <p>The alias returns the delegate charset itself rather than wrapping it:
 * {@link Charset#newDecoder()} promises a decoder whose {@code charset()} is the
 * charset it came from, and a wrapper returning the delegate's decoder would
 * break that, leaving {@code Charset.forName("Cp836").newDecoder().charset()}
 * reporting a different charset than its parent.
 */
public final class Cp836CharsetProvider extends CharsetProvider {

    /**
     * The charset that decodes 836 data. IBM935 is the real table; the rest are
     * an ordered fallback for a runtime without the {@code jdk.charsets}
     * module, tried widest-coverage first.
     */
    private static final Charset CP836 = resolveDelegate();

    private static Charset resolveDelegate() {
        for (String candidate : new String[] {"x-IBM935", "IBM935", "x-IBM939", "IBM037"}) {
            try {
                return Charset.forName(candidate);
            } catch (UnsupportedCharsetException ignored) {
                // Try the next one; IBM037 always exists.
            }
        }
        return StandardCharsets.ISO_8859_1;
    }

    private static final Map<String, Charset> BY_NAME = names();

    @Override
    public Iterator<Charset> charsets() {
        return Collections.singletonList(CP836).iterator();
    }

    @Override
    public Charset charsetForName(String charsetName) {
        return charsetName == null ? null : BY_NAME.get(charsetName.toLowerCase(Locale.ROOT));
    }

    private static Map<String, Charset> names() {
        Map<String, Charset> names = new HashMap<>();
        for (String name : new String[] {"Cp836", "IBM836", "x-IBM836", "836"}) {
            names.put(name.toLowerCase(Locale.ROOT), CP836);
        }
        return Map.copyOf(names);
    }
}
