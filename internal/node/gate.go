// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// This fixed BusyBox program runs only in the trusted, networkless guest.
// Docker's container configuration never contains a job command. Arguments
// arrive as NUL-delimited bytes, are never evaluated as shell text, and must
// all arrive before the single exec. A lost controller closes the one-shot
// input pipe. A stuck one stops sending pulses. In either case the watchdog
// terminates the main child of Docker init. The node still verifies removal.
const guestGate = `
read -r seconds count || exit 125
set --
while [ "$count" -gt 0 ]; do
    IFS= read -r -d '' arg || exit 125
    set -- "$@" "$arg"
    count=$((count - 1))
done
IFS= read -r go && [ "$go" = start ] || exit 125
exec 3<&0
(
    while IFS= read -t 6 -r pulse <&3 && [ "$pulse" = ok ]; do :; done
    kill -KILL "$$"
) &
exec 3<&- </dev/null
exec /bin/busybox timeout -s KILL "$seconds" "$@"
`

func (d *engine) Start(ctx context.Context, e Job) error {
	if e.Runtime != "dedicated" || d.input != nil || d.prepared != e.ContainerID ||
		!containerPattern.MatchString(e.ContainerID) || len(d.command) == 0 {
		return errEngine
	}
	command := d.command
	d.prepared, d.command = "", nil
	ctx, cancel := context.WithTimeout(ctx, launchTimeout)
	defer cancel()
	path := "/containers/" + e.ContainerID
	req, err := http.NewRequestWithContext(ctx, "POST", "http://localhost/v1.44"+path+"/attach?stream=1&stdin=1", nil)
	if err != nil {
		return errEngine
	}
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "tcp")
	res, err := d.tr.RoundTrip(req)
	if err != nil {
		return errEngine
	}
	pipe, ok := res.Body.(io.WriteCloser)
	if !ok || res.StatusCode != 101 || !strings.EqualFold(res.Header.Get("Upgrade"), "tcp") {
		res.Body.Close()
		return errEngine
	}
	d.input = pipe
	if d.exchange(ctx, "POST", path+"/start", nil, 204, nil) != nil {
		return errEngine
	}
	if e.VolumeID != "" && d.requireStage(ctx, e) != nil {
		return errStorage
	}
	var buf bytes.Buffer
	seconds := (time.Until(e.StopAt) + time.Second - 1) / time.Second
	if seconds < 1 || !validLease(e.LeaseUntil, time.Now()) {
		return errStale
	}
	fmt.Fprintf(&buf, "%d %d\n", seconds, len(command))
	for _, arg := range command {
		if strings.ContainsRune(arg, 0) {
			return errEngine
		}
		buf.WriteString(arg)
		buf.WriteByte(0)
	}
	buf.WriteString("start\n")
	return d.feed(ctx, buf.Bytes())
}

func (d *engine) feed(ctx context.Context, b []byte) error {
	if ctx.Err() != nil {
		return errEngine
	}
	pipe := d.input
	timer := time.AfterFunc(time.Second, func() { pipe.Close() })
	stop := context.AfterFunc(ctx, func() { pipe.Close() })
	n, err := pipe.Write(b)
	active := stop()
	if !timer.Stop() || !active || err != nil || n != len(b) {
		return errEngine
	}
	return nil
}
