// SPDX-License-Identifier: AGPL-3.0-only

package evidence

import (
	"errors"
	"fmt"
	"slices"
	"time"
)

// Operations records actual observations. Counter pointers distinguish an
// explicit zero from an absent measurement.
type Operations struct {
	Capacity     int             `json:"capacity"`
	Volumes      int             `json:"volumes"`
	MinVolumeMiB int             `json:"minVolumeMiB"`
	Receipts     int             `json:"receipts"`
	HistoryBytes int64           `json:"historyBytes"`
	RestartMS    int             `json:"restartMs"`
	HotUs        []int           `json:"hotUs"`
	ColdUs       []int           `json:"coldUs"`
	Hours        []Hour          `json:"hours"`
	Drills       []Drill         `json:"drills"`
	Checks       map[string]bool `json:"checks"`
	DrainSeconds int             `json:"drainSeconds"`
	Unexplained  *int            `json:"unexplained"`
}

type Hour struct {
	Start          time.Time `json:"start"`
	Steady         int       `json:"steady"`
	Peak           int       `json:"peak"`
	PeakSeconds    int       `json:"peakSeconds"`
	ExcessRejected int       `json:"excessRejected"`
	Valid          int       `json:"valid"`
	PlatformErrors *int      `json:"platformErrors"`
	Unknown        *int      `json:"unknown"`
	CleanupPending *int      `json:"cleanupPending"`
}

// A synthetic marker is written to a distinct file on the volume checked
// by both restore paths. Empty RestoredSHA256 means confirmed absent.
// Omitted or null means unknown and cannot attest to a recovery.
type WriteProbe struct {
	Issued         time.Time `json:"issued"`
	Confirmed      time.Time `json:"confirmed"`
	Readback       time.Time `json:"readback"`
	SHA256         string    `json:"sha256"`
	RestoredSHA256 *string   `json:"restoredSha256"`
}

type Drill struct {
	Writes        []WriteProbe `json:"writes"`
	Scope         string       `json:"scope"`
	Busy          *bool        `json:"busy"`
	Point         time.Time    `json:"point"`
	Fault         time.Time    `json:"fault"`
	Ready         time.Time    `json:"ready"`
	CatalogSHA256 string       `json:"catalogSha256"`
	Verified      bool         `json:"verified"`
}

// Check the actual acknowledgements through host loss. A scheduled attempt
// or a refused request cannot fill a gap between durable writes.
func (d Drill) checkWrites() error {
	if len(d.Writes) == 0 || d.Writes[0].Confirmed.After(d.Point) {
		return errors.New("missing confirmed marker at or before the recovery point")
	}
	var previous time.Time
	for _, w := range d.Writes {
		if !recordedUTC(w.Issued) || !recordedUTC(w.Confirmed) || !recordedUTC(w.Readback) ||
			w.Confirmed.Before(w.Issued) || w.Readback.Before(w.Confirmed) || !w.Readback.Before(d.Fault) ||
			!hexDigest.MatchString(w.SHA256) || w.RestoredSHA256 == nil {
			return errors.New("incomplete recovery write evidence")
		}
		if !previous.IsZero() && (!w.Confirmed.After(previous) || w.Confirmed.Sub(previous) > time.Minute) {
			return errors.New("recovery writes out of order or over one minute apart")
		}
		previous = w.Confirmed
		if w.Confirmed.After(d.Point) {
			if !w.Issued.After(d.Point) || *w.RestoredSHA256 != "" {
				return errors.New("ambiguous or unexpected post-point marker")
			}
		} else if *w.RestoredSHA256 != w.SHA256 {
			return errors.New("missing or altered recovery marker")
		}
	}
	if d.Fault.Sub(previous) > time.Minute {
		return errors.New("last confirmed write more than one minute before loss")
	}
	return nil
}

type Result struct {
	Platform       string `json:"platform"`
	Revision       string `json:"revision"`
	Capacity       int    `json:"capacity"`
	Valid          int64  `json:"valid"`
	PlatformErrors int64  `json:"platformErrors"`
	VolumeRPOms    int64  `json:"volumeRpoMs"`
	VolumeRTOms    int64  `json:"volumeRtoMs"`
	ServiceRPOms   int64  `json:"serviceRpoMs"`
	ServiceRTOms   int64  `json:"serviceRtoMs"`
}

var checks = []string{
	"linuxDocker", "offlineRebuild", "oldClient", "independentCopy", "independentDeletion", "keyRetrieval",
	"oldWriterFenced", "revocations", "receipts", "files", "newJob", "quotaBytes", "quotaInodes",
	"stateReserve", "spoolReserve", "cpu", "memory", "pids", "cleanupRecovery", "abruptRestart",
	"lostMount", "corruptCopy", "redaction", "rollback", "noDuplicate", "minuteWrites", "loadMix",
}

func latency(samples []int) bool {
	sorted := slices.Clone(samples)
	slices.Sort(sorted)
	return len(sorted) >= 100 && sorted[0] > 0 && sorted[(len(sorted)*95+99)/100-1] <= 200000
}

func recordedUTC(t time.Time) bool {
	_, offset := t.Zone()
	return !t.IsZero() && offset == 0
}

func (o Operations) Check() (Result, error) {
	var r Result
	for _, name := range checks {
		if !o.Checks[name] {
			return r, fmt.Errorf("missing passing observation for %s", name)
		}
	}
	if o.Capacity < 1 || o.Capacity > 128 || o.Volumes < 8 || o.MinVolumeMiB < 512 || o.Receipts < 10000 ||
		o.HistoryBytes <= 0 || o.RestartMS <= 0 || o.RestartMS > 5000 || !latency(o.HotUs) || !latency(o.ColdUs) {
		return r, errors.New("insufficient storage profile or historical query budget exceeded")
	}
	r.Capacity = o.Capacity
	if len(o.Hours) < 24 || o.DrainSeconds < 600 || o.Unexplained == nil || *o.Unexplained != 0 {
		return r, errors.New("missing sustained load or clean ten-minute drain")
	}
	now := time.Now()
	end := o.Hours[len(o.Hours)-1].Start.Add(time.Hour)
	// Compare whole seconds without multiplying an untrusted duration.
	if int64(o.DrainSeconds) > int64(now.Sub(end)/time.Second) {
		return r, errors.New("reported drain has not elapsed")
	}
	for i, h := range o.Hours {
		// The sustained soak requires a valid request in each phase.
		if h.PeakSeconds == 3600 && h.Steady != h.Peak || h.PeakSeconds < 3600 && h.Valid < 2 {
			return r, fmt.Errorf("inconsistent load phases in hour %d", i+1)
		}
		if h.Start.IsZero() || h.Start.Add(time.Hour).After(now) || i > 0 && !h.Start.Equal(o.Hours[i-1].Start.Add(time.Hour)) ||
			h.Steady != (o.Capacity*7+9)/10 || h.Peak != o.Capacity || h.PeakSeconds < 300 || h.PeakSeconds > 3600 ||
			h.ExcessRejected <= 0 || h.Valid <= 0 || h.Valid > 1<<40 || h.PlatformErrors == nil || *h.PlatformErrors < 0 || *h.PlatformErrors > h.Valid ||
			h.Unknown == nil || *h.Unknown != 0 || h.CleanupPending == nil || *h.CleanupPending < 0 || *h.CleanupPending > o.Capacity ||
			i >= 2 && *h.CleanupPending > *o.Hours[i-1].CleanupPending && *o.Hours[i-1].CleanupPending > *o.Hours[i-2].CleanupPending {
			return r, fmt.Errorf("incomplete or unsafe load hour %d", i+1)
		}
		r.Valid += int64(h.Valid)
		r.PlatformErrors += int64(*h.PlatformErrors)
	}
	if float64(r.PlatformErrors)/float64(r.Valid) >= 0.001 {
		return r, errors.New("platform failure budget exceeded")
	}
	// Count separate losses per scope. A single outage can exercise both restores.
	drills := slices.Clone(o.Drills)
	slices.SortFunc(drills, func(a, b Drill) int { return a.Fault.Compare(b.Fault) })
	type trials struct {
		count int
		busy  bool
		ready time.Time
	}
	byScope := map[string]*trials{"volume": {}, "service": {}}
	points := make(map[string]time.Time)
	for _, d := range drills {
		s := byScope[d.Scope]
		if s == nil || !d.Verified || d.Busy == nil || !recordedUTC(d.Point) || !recordedUTC(d.Fault) || !recordedUTC(d.Ready) ||
			d.Fault.Before(d.Point) || d.Ready.After(now) || !d.Ready.After(d.Fault) || d.Fault.Before(s.ready) ||
			!hexDigest.MatchString(d.CatalogSHA256) {
			return r, errors.New("incomplete, overlapping or inconsistent recovery drill")
		}
		if err := d.checkWrites(); err != nil {
			return r, fmt.Errorf("%s drill: %w", d.Scope, err)
		}
		// A checkpoint catalog records one TakenAt value for both restore paths.
		if point, ok := points[d.CatalogSHA256]; ok && !point.Equal(d.Point) {
			return r, errors.New("inconsistent recovery point for catalog")
		}
		points[d.CatalogSHA256] = d.Point
		s.count++
		s.ready = d.Ready
		s.busy = s.busy || *d.Busy
		rpo, rto := d.Fault.Sub(d.Point), d.Ready.Sub(d.Fault)
		if rpo > 15*time.Minute || rto > 60*time.Minute {
			return r, fmt.Errorf("%s recovery budget exceeded", d.Scope)
		}
		if d.Scope == "volume" {
			r.VolumeRPOms = max(r.VolumeRPOms, rpo.Milliseconds())
			r.VolumeRTOms = max(r.VolumeRTOms, rto.Milliseconds())
		} else {
			r.ServiceRPOms = max(r.ServiceRPOms, rpo.Milliseconds())
			r.ServiceRTOms = max(r.ServiceRTOms, rto.Milliseconds())
		}
	}
	for scope, s := range byScope {
		if s.count < 3 || !s.busy {
			return r, fmt.Errorf("need three %s drills including a busy writer", scope)
		}
	}
	return r, nil
}
