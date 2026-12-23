package main

import (
	"net/http/httptest"
	"testing"
	"time"
)

func TestClientIPIgnoresForgedXRealIP(t *testing.T) {
	req := httptest.NewRequest("POST", "/hit", nil)
	req.RemoteAddr = "127.0.0.1:4321"
	req.Header.Set("X-Real-IP", "203.0.113.9")
	req.Header.Set("X-Forwarded-For", "198.51.100.1, 192.0.2.7")

	if got, want := clientIP(req), "192.0.2.7"; got != want {
		t.Fatalf("clientIP = %q, want %q", got, want)
	}
}

func TestClientIPFallsBackToRemoteAddr(t *testing.T) {
	req := httptest.NewRequest("POST", "/hit", nil)
	req.RemoteAddr = "127.0.0.1:4321"

	if got, want := clientIP(req), "127.0.0.1"; got != want {
		t.Fatalf("clientIP = %q, want %q", got, want)
	}
}

func TestAllowHitRateLimit(t *testing.T) {
	s := &server{hits: map[string][]time.Time{}}
	for i := 0; i < hitWindowMax; i++ {
		if !s.allowHit("192.0.2.1") {
			t.Fatalf("hit %d was rejected", i+1)
		}
	}
	if s.allowHit("192.0.2.1") {
		t.Fatal("hit above the per-minute limit was accepted")
	}

	s.hits["192.0.2.2"] = []time.Time{time.Now().Add(-2 * hitWindow)}
	if !s.allowHit("192.0.2.2") {
		t.Fatal("expired bucket was not treated as a fresh window")
	}
}

func TestAllowHitSweepsExpiredBuckets(t *testing.T) {
	now := time.Now()
	s := &server{hits: map[string][]time.Time{
		"old":   {now.Add(-2 * hitWindow)},
		"fresh": {now.Add(-5 * time.Second)},
	}}

	if !s.allowHit("192.0.2.3") {
		t.Fatal("valid hit was rejected")
	}
	if _, ok := s.hits["old"]; ok {
		t.Fatal("expired IP bucket was not swept")
	}
	if _, ok := s.hits["fresh"]; !ok {
		t.Fatal("active IP bucket was swept")
	}
	if _, ok := s.hits["192.0.2.3"]; !ok {
		t.Fatal("new IP bucket was not recorded")
	}
}
