//! Kafka-compatible MurmurHash2 partition calculation.
//!
//! Mirrors `org.apache.kafka.common.utils.Utils.murmur2` and `Utils.toPositive`
//! so the explicit "locate partition by key" switch produces the exact same
//! partition as standard Java / franz-go Kafka producers.

/// Computes Kafka's 32-bit MurmurHash2 (seed `0x9747b28c`, little-endian).
pub fn murmur2(data: &[u8]) -> u32 {
    const SEED: u32 = 0x9747_b28c;
    const M: u32 = 0x5bd1_e995;
    const R: u32 = 24;

    let length = data.len();
    let mut h: u32 = SEED ^ (length as u32);
    let length4 = length / 4;

    for i in 0..length4 {
        let i4 = i * 4;
        let mut k: u32 = (data[i4] as u32)
            | ((data[i4 + 1] as u32) << 8)
            | ((data[i4 + 2] as u32) << 16)
            | ((data[i4 + 3] as u32) << 24);
        k = k.wrapping_mul(M);
        k ^= k >> R;
        k = k.wrapping_mul(M);

        h = h.wrapping_mul(M);
        h ^= k;
    }

    let rem = length & 3;
    let base = length & !3;
    if rem >= 3 {
        h ^= (data[base + 2] as u32) << 16;
    }
    if rem >= 2 {
        h ^= (data[base + 1] as u32) << 8;
    }
    if rem >= 1 {
        h ^= data[base] as u32;
        h = h.wrapping_mul(M);
    }

    h ^= h >> 13;
    h = h.wrapping_mul(M);
    h ^= h >> 15;
    h
}

/// Returns the partition a standard Kafka producer chooses for `key` given `partition_count`.
pub fn key_partition(key: &[u8], partition_count: i32) -> i32 {
    if partition_count <= 0 {
        return 0;
    }
    ((murmur2(key) & 0x7fff_ffff) % (partition_count as u32)) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn murmur2_matches_apache_kafka_reference_vectors() {
        // Known vectors from Apache Kafka UtilsTest.testMurmur2
        assert_eq!(murmur2(b"21") as i32, -973932308);
        assert_eq!(murmur2(b"foobar") as i32, -790332482);
        assert_eq!(murmur2(b"a-little-bit-long-string") as i32, -985981536);
        assert_eq!(murmur2(b"a-little-bit-longer-string") as i32, -1486304829);
        assert_eq!(murmur2(b"lkjh234lh9fiuh90y23oiuhsafujhadof229phr9h19h89h8") as i32, -58897971);
        assert_eq!(murmur2(&[b'a', b'b', b'c']) as i32, 479470107);
    }

    #[test]
    fn key_partition_is_in_range_and_deterministic() {
        for count in [1, 2, 3, 12, 50] {
            for key in ["order-9999", "A1001", "中文key", ""] {
                let p = key_partition(key.as_bytes(), count);
                assert!(p >= 0 && p < count, "partition {p} out of range for count {count}");
                assert_eq!(p, key_partition(key.as_bytes(), count));
            }
        }
        assert_eq!(key_partition(b"any", 0), 0);
    }
}
