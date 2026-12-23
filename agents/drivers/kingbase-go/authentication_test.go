package main

import (
	"bytes"
	"encoding/binary"
	"net"
	"testing"
	"time"

	"gitea.com/kingbase/gokb"
)

type authTranscript struct {
	net.Conn
	server *bytes.Reader
	client bytes.Buffer
}

func (a *authTranscript) Dial(string, string) (net.Conn, error)                       { return a, nil }
func (a *authTranscript) DialTimeout(string, string, time.Duration) (net.Conn, error) { return a, nil }
func (a *authTranscript) Read(p []byte) (int, error)                                  { return a.server.Read(p) }
func (a *authTranscript) Write(p []byte) (int, error)                                 { return a.client.Write(p) }
func (a *authTranscript) Close() error                                                { return nil }
func (a *authTranscript) SetDeadline(time.Time) error                                 { return nil }

func TestKingbasePasswordHandshake(t *testing.T) {
	// Independent OpenSSL vectors. Salt includes NUL and a non-UTF8 byte.
	for _, tc := range []struct {
		name string
		code byte
		want string
	}{
		{"SM3", 13, "sm3a59ea6bdb831262df60be1ff74773507d613c48f95eeaf0513f10bd50765c1a3"},
		{"MD5", 5, "md558230fe4b88bb84c500b931b28630273"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := &authTranscript{server: bytes.NewReader([]byte{
				'R', 0, 0, 0, 12, 0, 0, 0, tc.code, 0, 255, 1, 66,
				'R', 0, 0, 0, 8, 0, 0, 0, 0,
				'Z', 0, 0, 0, 5, 'I',
			})}
			params := connectParams{
				Host: "localhost", Port: 54321, Database: "test",
				Username: "tester", Password: "test-pass",
			}
			conn, err := gokb.DialOpen(a, buildDSNWithSSLMode(params, "disable"))
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			packets := a.client.Bytes()
			response := packets[binary.BigEndian.Uint32(packets):]
			if len(response) != len(tc.want)+6 || response[0] != 'p' ||
				int(binary.BigEndian.Uint32(response[1:])) != len(response)-1 || string(response[5:]) != tc.want+"\x00" {
				t.Fatal("incorrect password packet")
			}
		})
	}
}
