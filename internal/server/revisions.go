// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

// Accept exactly one quoted strong tag or the create-only wildcard. Never
// interpret an empty, weak, repeated or ambiguous condition as an overwrite.
var strongTag = regexp.MustCompile(`^"[!#-~]*"$`)

func revisionHeader(h http.Header) (string, reply) {
	match, none := h.Values("If-Match"), h.Values("If-None-Match")
	switch {
	case len(match)+len(none) == 0:
		return "", fail(428, "precondition_required", "Supply If-Match with the current ETag or If-None-Match: * to create")
	case len(match)+len(none) != 1:
		return "", invalid
	case len(none) == 1 && none[0] == "*":
		return "*", reply{}
	case len(match) == 1 && strongTag.MatchString(match[0]):
		return match[0], reply{}
	default:
		return "", invalid
	}
}

func (s *Server) readRevision(r *http.Request, id, epoch string) reply {
	params, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(params) != 1 || len(params["path"]) != 1 || params.Get("path") == "" {
		return invalid
	}
	f, err := s.spool(nil)
	if err != nil {
		return storageFault
	}
	tag, err := s.store.ReadRevision(r.Context(), id, params.Get("path"), epoch, f)
	if err == nil {
		_, err = f.Seek(0, io.SeekStart)
	}
	if err != nil {
		f.Close()
		return fileError(err)
	}
	return reply{status: 200, file: f, etag: tag}
}

func (s *Server) revise(q request, v *Volume) reply {
	if q.revision == nil {
		return invalid
	}
	q.revision.Epoch = v.FileEpoch
	// Persist the possible change before the filesystem effect. A definite
	// rejection must not make a previously protected volume appear dirty.
	previous, generation := v.DirtySince, v.Generation
	v.changed()
	var tag string
	err := s.effect([]string{v.ID}, func() error {
		var err error
		tag, err = s.store.PutRevision(s.ctx, v.ID, q.query, q.upload, *q.revision)
		return err
	})
	switch {
	case errors.Is(err, volume.ErrPrecondition):
		v.DirtySince, v.Generation = previous, generation
		return fail(412, "precondition_failed", "Read the current file before saving or choose a new path")
	case errors.Is(err, volume.ErrLimit), errors.Is(err, volume.ErrUnsafe):
		v.DirtySince, v.Generation = previous, generation
		return fileError(err)
	case err != nil:
		// A sync failure following rename can leave the new bytes visible.
		return fail(503, "unknown_outcome", "Check storage and read the file before making another change")
	}
	return reply{status: 200, etag: tag, data: map[string]any{"path": q.query, "size": q.size, "etag": tag}}
}
