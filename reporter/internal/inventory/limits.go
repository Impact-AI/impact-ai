// SPDX-License-Identifier: Apache-2.0

package inventory

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"slices"
)

// Encoded is a snapshot ready to send.
type Encoded struct {
	// Body is the gzip-compressed JSON request body.
	Body []byte
	// Snapshot is what Body holds: the input without the workloads the limits cut.
	Snapshot *Snapshot
	// Workloads is how many workloads Body holds; Dropped how many the limits
	// cut. Services and ServicesDropped say the same of the services (a
	// service's own workloads beyond MaxServiceWorkloads are not counted).
	// RawBytes is the size before compression.
	Workloads       int
	Dropped         int
	Services        int
	ServicesDropped int
	RawBytes        int
}

// encode marshals the snapshot with exactly the given workloads (sorted by
// identity) and services (already normalized) and gzips it. The snapshot itself
// is not changed.
func encode(s *Snapshot, workloads []Workload, services []Service) (body []byte, raw int, kept *Snapshot, err error) {
	out := *s
	out.Workloads = nonNil(slices.Clone(workloads))
	sortWorkloads(out.Workloads)
	if s.Services != nil { // nil means not reported: the field stays out of the body
		out.Services = nonNil(services)
	} else {
		out.Services = nil
	}
	data, err := json.Marshal(&out)
	if err != nil {
		return nil, 0, nil, err
	}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(data); err != nil {
		return nil, 0, nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, 0, nil, err
	}
	return buf.Bytes(), len(data), &out, nil
}

// Encode produces the request body within ingest's limits: at most
// MaxWorkloads workloads, MaxServices services of at most MaxServiceWorkloads
// workloads each, and MaxBodyBytes of gzip. Over the limits it keeps the
// workloads with the most pods (then by identity) and drops the rest, using the
// largest set whose body still fits. The services are cut to the first
// MaxServices by namespace and name; only when the body is too large with no
// workload at all are more of them dropped, from the end.
func Encode(s *Snapshot) (Encoded, error) {
	ordered := slices.Clone(s.Workloads)
	slices.SortStableFunc(ordered, byPriority)
	n := min(len(ordered), MaxWorkloads)
	services := normalizeServices(s.Services)
	m := min(len(services), MaxServices)

	body, raw, kept, err := encode(s, ordered[:n], services[:m])
	if err != nil {
		return Encoded{}, err
	}
	if len(body) > MaxBodyBytes {
		// Invariant: the first lo workloads fit, the first hi do not.
		lo, hi := 0, n
		if body, raw, kept, err = encode(s, nil, services[:m]); err != nil {
			return Encoded{}, err
		}
		if len(body) > MaxBodyBytes {
			// Not even the services alone: keep the most of them that fit.
			slo, shi := 0, m
			if body, raw, kept, err = encode(s, nil, nil); err != nil {
				return Encoded{}, err
			}
			for shi-slo > 1 {
				mid := slo + (shi-slo)/2
				b, r, k, err := encode(s, nil, services[:mid])
				if err != nil {
					return Encoded{}, err
				}
				if len(b) <= MaxBodyBytes {
					slo, body, raw, kept = mid, b, r, k
				} else {
					shi = mid
				}
			}
			m = slo
			return Encoded{Body: body, Snapshot: kept, Workloads: 0, Dropped: len(s.Workloads), Services: m, ServicesDropped: len(s.Services) - m, RawBytes: raw}, nil
		}
		for hi-lo > 1 {
			mid := lo + (hi-lo)/2
			b, r, k, err := encode(s, ordered[:mid], services[:m])
			if err != nil {
				return Encoded{}, err
			}
			if len(b) <= MaxBodyBytes {
				lo, body, raw, kept = mid, b, r, k
			} else {
				hi = mid
			}
		}
		n = lo
	}
	return Encoded{Body: body, Snapshot: kept, Workloads: n, Dropped: len(s.Workloads) - n, Services: m, ServicesDropped: len(s.Services) - m, RawBytes: raw}, nil
}
