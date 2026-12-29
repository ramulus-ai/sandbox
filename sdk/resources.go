// SPDX-License-Identifier: Apache-2.0

package sdk

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
)

func (c *Client) Health(ctx context.Context) error {
	return c.read(ctx, "/healthz", nil)
}

func (c *Client) Usage(ctx context.Context) (Usage, error) { return get[Usage](ctx, c, "usage") }

func (c *Client) Info(ctx context.Context) (Info, error) {
	return get[Info](ctx, c, "info")
}

func (c *Client) ListOperations(ctx context.Context) ([]Operation, error) {
	return list[Operation](ctx, c, "operations")
}

func (c *Client) GetOperation(ctx context.Context, id string) (Operation, error) {
	return get[Operation](ctx, c, "operations/"+url.PathEscape(id))
}

func (c *Client) GetOperationByKey(ctx context.Context, key string) (Operation, error) {
	if err := checkKey(key); err != nil {
		return Operation{}, err
	}
	return get[Operation](ctx, c, "operations/by-key/"+url.PathEscape(key))
}

func volume(id string) string { return "volumes/" + url.PathEscape(id) }

func (c *Client) ListVolumes(ctx context.Context) ([]Volume, error) {
	return list[Volume](ctx, c, "volumes")
}

func (c *Client) GetVolume(ctx context.Context, id string) (Volume, error) {
	return get[Volume](ctx, c, volume(id))
}

func (c *Client) CreateVolume(ctx context.Context, key, name string) (Result[Volume], error) {
	return post[Volume](ctx, c, key, "volumes", map[string]string{"name": name})
}

func (c *Client) WakeVolume(ctx context.Context, key, id string) (Result[Volume], error) {
	return post[Volume](ctx, c, key, volume(id)+"/wake", struct{}{})
}

// StopVolume retains files. A busy volume needs a separate CancelJob first.
func (c *Client) StopVolume(ctx context.Context, key, id string) (Result[Volume], error) {
	return post[Volume](ctx, c, key, volume(id)+"/stop", struct{}{})
}

func remove(ctx context.Context, c *Client, key, path, id, confirm string) (Result[Deletion], error) {
	if id == "" || confirm != id {
		return Result[Deletion]{}, errors.New("confirmation must match the resource ID")
	}
	return post[Deletion](ctx, c, key, path+"/delete", map[string]string{"confirm": confirm})
}

// DeleteVolume permanently removes a stopped volume. Snapshots survive.
// The server enforces the stopped state again at the time of deletion.
func (c *Client) DeleteVolume(ctx context.Context, key, id, confirm string) (Result[Deletion], error) {
	if err := checkKey(key); err != nil {
		return Result[Deletion]{}, err
	}
	if id == "" || confirm != id {
		return Result[Deletion]{}, errors.New("confirmation must match the volume ID")
	}
	v, err := c.GetVolume(ctx, id)
	if err != nil {
		// After successful deletion the volume is gone. Allow the same key to
		// retrieve its original receipt without treating every 404 as success.
		var api *APIError
		if !errors.As(err, &api) || api.StatusCode != http.StatusNotFound {
			return Result[Deletion]{}, err
		}
		op, lookupErr := c.GetOperationByKey(ctx, key)
		if lookupErr != nil || op.ResourceID != id || op.State != "succeeded" {
			return Result[Deletion]{}, err
		}
	} else if v.State != "stopped" {
		return Result[Deletion]{}, fmt.Errorf("volume %s is %s. Stop it before deleting", id, v.State)
	}
	return remove(ctx, c, key, volume(id), id, confirm)
}

func (c *Client) ListFiles(ctx context.Context, id string) ([]File, error) {
	return list[File](ctx, c, volume(id)+"/files")
}

// DownloadFile streams bytes to dst. Discard partial data on error.
func (c *Client) DownloadFile(ctx context.Context, id, path string, dst io.Writer) error {
	return c.read(ctx, "/v1/"+volume(id)+"/file?path="+url.QueryEscape(path), dst)
}

const MaxUploadBytes = 16 << 20

func (c *Client) UploadFile(ctx context.Context, key, id, path string, src io.Reader) (Result[File], error) {
	data, err := io.ReadAll(io.LimitReader(src, MaxUploadBytes+1))
	if err != nil {
		return Result[File]{}, err
	}
	if len(data) > MaxUploadBytes {
		return Result[File]{}, errors.New("file exceeds 16 MiB upload limit")
	}
	return mutate[File](ctx, c, key, http.MethodPut, volume(id)+"/file?path="+url.QueryEscape(path), "application/octet-stream", bytes.NewReader(data))
}

// ExportVolume streams the encrypted backup. Discard partial data on error.
func (c *Client) ExportVolume(ctx context.Context, id string, dst io.Writer) error {
	return c.read(ctx, "/v1/"+volume(id)+"/export", dst)
}

// ImportVolume streams a backup into a new volume. The server needs the
// original recovery key. Reopen src for an explicit retry with the same key.
func (c *Client) ImportVolume(ctx context.Context, key, name string, src io.Reader) (Result[Volume], error) {
	// The caller owns src. Do not buffer or automatically replay a large stream.
	return mutate[Volume](ctx, c, key, http.MethodPost, "volumes/import?name="+url.QueryEscape(name), "application/octet-stream", struct{ io.Reader }{src})
}

func (c *Client) ListSnapshots(ctx context.Context) ([]Snapshot, error) {
	return list[Snapshot](ctx, c, "snapshots")
}

func (c *Client) CreateSnapshot(ctx context.Context, key, volumeID string) (Result[Snapshot], error) {
	return post[Snapshot](ctx, c, key, volume(volumeID)+"/snapshots", struct{}{})
}

func (c *Client) RestoreSnapshot(ctx context.Context, key, id, name string) (Result[Volume], error) {
	return post[Volume](ctx, c, key, "snapshots/"+url.PathEscape(id)+"/restore", map[string]string{"name": name})
}

func (c *Client) DeleteSnapshot(ctx context.Context, key, id, confirm string) (Result[Deletion], error) {
	return remove(ctx, c, key, "snapshots/"+url.PathEscape(id), id, confirm)
}

func (c *Client) ListCredentials(ctx context.Context) ([]Credential, error) {
	return list[Credential](ctx, c, "credentials")
}

// ErrTokenUnavailable indicates an existing credential whose one-time token
// cannot be retrieved. Revoke the returned credential ID if it was lost.
var ErrTokenUnavailable = errors.New("one-time token unavailable on replay")

func (req CredentialRequest) validate() error {
	if req.TTLSeconds < 60 || req.TTLSeconds > 2592000 {
		return errors.New("credential lifetime must be 60–2592000 seconds")
	}
	return nil
}

func (c *Client) CreateCredential(ctx context.Context, key string, req CredentialRequest) (Result[IssuedCredential], error) {
	if err := req.validate(); err != nil {
		return Result[IssuedCredential]{}, err
	}
	type issued struct {
		Credential
		Token string `json:"token"`
	}
	wire, err := post[issued](ctx, c, key, "credentials", req)
	result := Result[IssuedCredential]{Key: wire.Key, OperationID: wire.OperationID, Value: IssuedCredential(wire.Value)}
	if err == nil && result.Value.Token == "" {
		err = ErrTokenUnavailable
	}
	return result, err
}

func (c *Client) RevokeCredential(ctx context.Context, key, id string) (Result[Credential], error) {
	return post[Credential](ctx, c, key, "credentials/"+url.PathEscape(id)+"/revoke", struct{}{})
}
