package com.dbx.agent.db2;

import org.junit.jupiter.api.Test;

import java.nio.charset.Charset;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

class Cp836CharsetProviderTest {

    /**
     * The whole point of the provider: the name the DB2 driver asks for has to be
     * resolvable. Asserting against the JDK directly would be brittle if a future
     * JDK adds 836, so this asserts what the driver does instead.
     */
    @Test
    void cp836ResolvesInsteadOfThrowing() {
        assertNotNull(new Cp836CharsetProvider().charsetForName("Cp836"),
            "the DB2 driver calls Charset.forName(\"Cp836\") and fails without this");
    }

    @Test
    void everyAliasTheDriverMightUseResolves() {
        Cp836CharsetProvider provider = new Cp836CharsetProvider();
        Charset canonical = provider.charsetForName("Cp836");

        for (String alias : new String[] {"IBM836", "cp836", "836", "x-IBM836", "CP836", "X-IBM836"}) {
            assertSame(canonical, provider.charsetForName(alias), "alias " + alias);
        }
    }

    @Test
    void unknownNamesAreLeftToTheOtherProviders() {
        Cp836CharsetProvider provider = new Cp836CharsetProvider();

        assertNull(provider.charsetForName("UTF-8"), "a provider must only claim what it owns");
        assertNull(provider.charsetForName("IBM500"));
        assertNull(provider.charsetForName(null));
    }

    /**
     * Charset.newDecoder() promises a decoder whose charset() is its parent. The
     * alias hands out the delegate charset itself so that holds; a wrapper would
     * report IBM037 here and break callers that check the decoder's charset.
     */
    @Test
    void decoderBelongsToTheCharsetItCameFrom() {
        Charset cp836 = new Cp836CharsetProvider().charsetForName("Cp836");

        assertSame(cp836, cp836.newDecoder().charset());
        assertSame(cp836, cp836.newEncoder().charset());
    }

    /**
     * 037 stands in for 836, so the invariant EBCDIC range has to decode the way
     * real data shows up: 836 columns here keep ASCII text.
     */
    @Test
    void asciiTextInAn836ColumnDecodes() {
        Charset cp836 = new Cp836CharsetProvider().charsetForName("Cp836");

        assertEquals("ABC123XY", new String("ABC123XY".getBytes(Charset.forName("IBM037")), cp836));
        assertEquals("0123456789",
            new String("0123456789".getBytes(Charset.forName("IBM037")), cp836));
    }

    /**
     * The delegate has to be 935, not 037. Verified against the real CP836 in
     * IBM SDK 8: 836 byte-for-byte matches 935 except the two SO/SI shift bytes,
     * while it differs from 037 in 97 places - 37 of them inside ASCII, since 037
     * is a Western European page. Aliasing to 037 mangled catalog text.
     */
    @Test
    void theDelegateIsTheChineseEbcicPageNotTheWesternOne() {
        Charset cp836 = new Cp836CharsetProvider().charsetForName("Cp836");

        assertEquals("x-IBM935", cp836.name(),
            "836 is the 935 table; 037 differs in 97 bytes including 37 inside ASCII");
    }

    /**
     * The point of choosing 935: double-byte Chinese round-trips. Real 836 data
     * is written in the 935 layout, so decoding it as 037 turned every CJK
     * character into a replacement character.
     */
    @Test
    void doubleByteChineseRoundTripsThroughTheAlias() {
        Charset cp836 = new Cp836CharsetProvider().charsetForName("Cp836");

        for (String text : new String[] {"中文", "数据库", "测试数据", "ＡＢＣ"}) {
            byte[] encoded = text.getBytes(cp836);
            assertEquals(text, new String(encoded, cp836), text);
        }
        // SO/SI framing is what marks a double-byte run; a Western page has no
        // such concept, so seeing it confirms the right table is in use.
        assertArrayEquals(new byte[] {0x0E, 0x5B, (byte) 0xCF, 0x0F}, "中".getBytes(cp836));
    }

    @Test
    void theProviderAdvertisesTheCharsetItOwns() {
        assertTrue(new Cp836CharsetProvider().charsets().hasNext());
    }

    /**
     * The service file is what makes the alias reachable through
     * Charset.forName, which is the only lookup path the driver uses. A provider
     * class that exists but is not registered is dead code, so this checks the
     * resource ships with the agent.
     */
    @Test
    void theProviderIsRegisteredAsAService() throws Exception {
        try (java.io.InputStream in = Cp836CharsetProvider.class.getClassLoader()
                 .getResourceAsStream("META-INF/services/java.nio.charset.spi.CharsetProvider")) {
            assertNotNull(in, "META-INF/services registration is missing from the agent jar");
            String registered = new String(in.readAllBytes(), java.nio.charset.StandardCharsets.UTF_8).trim();
            assertEquals("com.dbx.agent.db2.Cp836CharsetProvider", registered);
        }
    }
}
