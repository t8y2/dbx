package main

import (
	"encoding/json"
	"math"
)

func addPageBytes(total, additional int64) int64 {
	if additional > math.MaxInt64-total {
		return math.MaxInt64
	}
	return total + additional
}

func pageTextBytes(text string) int64 {
	var units int64
	for _, value := range text {
		units++
		if value > 0xFFFF {
			units++
		}
	}
	if units > math.MaxInt64/6 {
		return math.MaxInt64
	}
	return units * 6
}

func pageValueBytes(value any) int64 {
	var payload int64
	switch item := value.(type) {
	case nil:
	case string:
		payload = pageTextBytes(item)
	case json.Number:
		payload = pageTextBytes(string(item))
		if payload < 128 {
			payload = 128
		}
	case []any:
		payload = pageRowBytes(item)
	case map[string]any:
		payload = 24
		for key, entry := range item {
			payload = addPageBytes(payload, addPageBytes(24, pageTextBytes(key)))
			payload = addPageBytes(payload, pageValueBytes(entry))
		}
	default:
		// Scalar values are normalized by scanRow before entering the cursor.
		payload = 128
	}
	return addPageBytes(24, payload)
}

func pageRowBytes(row []any) int64 {
	total := int64(24)
	for _, value := range row {
		total = addPageBytes(total, pageValueBytes(value))
	}
	return total
}
