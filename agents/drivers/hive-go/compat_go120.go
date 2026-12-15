package main

// Go 1.20 is the newest toolchain whose binaries still run on Windows 7.
// These helpers stand in for the min/max builtins and clear() introduced in
// Go 1.21 so the agent can be built with a Windows 7 compatible toolchain.

type ordered interface {
	~int | ~int8 | ~int16 | ~int32 | ~int64 |
		~uint | ~uint8 | ~uint16 | ~uint32 | ~uint64 | ~uintptr |
		~float32 | ~float64 | ~string
}

func minOf[T ordered](a, b T) T {
	if b < a {
		return b
	}
	return a
}

func maxOf[T ordered](a, b T) T {
	if b > a {
		return b
	}
	return a
}

func wipeBytes(buf []byte) {
	for index := range buf {
		buf[index] = 0
	}
}
