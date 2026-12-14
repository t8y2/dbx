package com.dbx.agent.db2;

import java.nio.charset.Charset;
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
 * <p>836 is served by IBM037. Both use the same single-byte EBCDIC layout for
 * the invariant character set, so digits, Latin letters and the punctuation in
 * this catalog decode correctly. 836 adds double-byte Chinese on top; text using
 * those ranges will not decode here. A database that actually stores non-ASCII
 * in an 836 column needs a real 836 mapping table.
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

    private static final Charset CP836 = Charset.forName("IBM037");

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
