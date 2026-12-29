// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

type login struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func loginPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "sandbox", "login.json"), nil
}

func (l login) save() error {
	path, err := loginPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), "login-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(l)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func (a *app) connect() (*sdk.Client, string, error) {
	if a.url == "" {
		a.url = os.Getenv("SANDBOX_URL")
	}
	hasEnvToken := os.Getenv("SANDBOX_TOKEN") != "" || os.Getenv("SANDBOX_TOKEN_FILE") != ""
	pairing := a.action == "login" && (a.pair || !a.stdinToken && a.tokenFile == "" && !hasEnvToken)
	var token string
	var err error
	switch {
	case a.action == "health" || pairing:
		// No credential reads for anonymous requests.
	case a.stdinToken && a.tokenFile != "":
		return nil, "", errors.New("choose one of --token-file and --token-stdin")
	case a.stdinToken || a.tokenFile != "":
		var data []byte
		if a.stdinToken {
			data, err = io.ReadAll(a.in)
		} else {
			data, err = os.ReadFile(a.tokenFile)
		}
		token = strings.TrimSpace(string(data))
	case hasEnvToken:
		token, err = sdk.TokenFromEnv()
	default:
		path, pathErr := loginPath()
		if pathErr != nil {
			return nil, "", pathErr
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
			return nil, "", readErr
		}
		if readErr == nil {
			var saved login
			if json.Unmarshal(data, &saved) != nil || saved.URL == "" {
				return nil, "", errors.New("invalid saved login, run sandbox login again")
			}
			if a.url != "" && strings.TrimRight(a.url, "/") != saved.URL {
				return nil, "", errors.New("saved login belongs to a different server, provide a token for this URL")
			}
			a.url, token = saved.URL, saved.Token
		}
	}
	if err != nil {
		return nil, "", err
	}
	if a.action != "health" && !pairing && strings.TrimSpace(token) == "" {
		return nil, "", errors.New("provide --token-file, SANDBOX_TOKEN or SANDBOX_TOKEN_FILE, or use sandbox login")
	}
	client, err := sdk.New(a.url, token)
	return client, strings.TrimSpace(token), err
}

func logout() (reply, error) {
	path, err := loginPath()
	if err != nil {
		return reply{}, err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return reply{}, err
	}
	return value("Local login removed", nil)
}

func (a *app) login(ctx context.Context, token string) (reply, error) {
	if token == "" {
		p, err := a.client.StartPairing(ctx)
		if err != nil {
			return reply{}, err
		}
		instruction := fmt.Sprintf("sandbox pair %s NAME --ttl 1h", p.Code)
		if a.json {
			json.NewEncoder(a.errOut).Encode(map[string]any{"pairing": p, "instruction": instruction})
		} else {
			fmt.Fprintf(a.errOut, "Device code %s  ·  expires %s\nAsk the administrator to replace NAME and run\n  %s\n", p.Code, p.ExpiresAt.Format(time.RFC3339), instruction)
		}
		issued, err := a.client.WaitPairing(ctx, p)
		if err != nil {
			var api *sdk.APIError
			if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &api) && api.StatusCode == 410) {
				return reply{}, errors.New("device code expired, run sandbox login again")
			}
			return reply{}, err
		}
		token = issued.Token
		a.client, err = sdk.New(a.client.String(), token)
		if err != nil {
			return reply{}, err
		}
	}
	info, err := a.client.Info(ctx)
	if err != nil {
		return reply{}, err
	}
	if err := (login{URL: a.client.String(), Token: token}).save(); err != nil {
		return reply{}, err
	}
	return value(info, nil)
}

// Allocate the destination before requesting a one-time credential. Never
// overwrite an earlier token or leave a partial download on failure.
func saveNew(path string, write func(io.Writer) error) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	err = write(f)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(path)
	}
	return err
}

func (a *app) issue(ctx context.Context) (reply, error) {
	if a.ttl%time.Second != 0 {
		return reply{}, errors.New("use a whole number of seconds for --ttl")
	}
	req := sdk.CredentialRequest{Name: a.args[len(a.args)-1], TTLSeconds: int(a.ttl / time.Second), VolumeID: a.job.VolumeID}
	if a.action == "pair" {
		return mutation(a.client.ApprovePairing(ctx, a.key, a.args[0], req))
	}
	var r reply
	err := saveNew(a.path, func(w io.Writer) error {
		issued, err := a.client.CreateCredential(ctx, a.key, req)
		r = reply{OperationID: issued.OperationID, Key: issued.Key, Value: issued.Value.Credential, Path: a.path}
		if err == nil {
			_, err = fmt.Fprintln(w, issued.Value.Token)
		}
		return err
	})
	if cred, ok := r.Value.(sdk.Credential); err != nil && ok && cred.ID != "" {
		return r, fmt.Errorf("%w. If the token was lost, run sandbox credential revoke %s", err, cred.ID)
	}
	return r, err
}
