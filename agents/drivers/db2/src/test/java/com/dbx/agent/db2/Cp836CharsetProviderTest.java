package com.dbx.agent.db2;

import org.junit.jupiter.api.Test;

import java.nio.charset.Charset;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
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
     * The limitation is real and worth pinning: 836 carries double-byte Chinese
     * that the 037 delegate cannot represent. If someone later stores Chinese in
     * an 836 column this test records why it would come back wrong.
     */
    @Test
    void doubleByteChineseIsNotRepresentableThroughTheAlias() {
        Charset cp836 = new Cp836CharsetProvider().charsetForName("Cp836");

        assertFalse(cp836.newEncoder().canEncode("中文"),
            "836 carries double-byte Chinese; the 037 delegate cannot encode it");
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
