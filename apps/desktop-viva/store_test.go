package main

import "testing"

func TestTableIsReadByAnIndex(t *testing.T) {
	p := &documentsPage{}
	s := &p.index
	if s.keys() != nil || !p.writable() {
		t.Fatal("a table that is not known yet has keys, or is read-only")
	}
	s.table = &dynamoTable{dynamoKeys: dynamoKeys{Partition: dynamoKey{"customer"}, Sort: &dynamoKey{"number"}}, Indexes: []dynamoIndex{
		{Name: "by-city", Kind: "global", Projection: "KEYS_ONLY", dynamoKeys: dynamoKeys{Partition: dynamoKey{"city"}}},
		{Name: "by-day", Kind: "local", Projection: "ALL", dynamoKeys: dynamoKeys{Partition: dynamoKey{"customer"}, Sort: &dynamoKey{"day"}}},
	}}
	for _, c := range []struct {
		chosen, partition, sort, label string
		writable                       bool
	}{
		{"", "customer", "number", "", true},
		{"by-city", "city", "", "by-city (GSI · KEYS_ONLY)", false},
		{"by-day", "customer", "day", "by-day (LSI · ALL)", true},
		{"gone", "customer", "number", "", true},
	} {
		s.chosen = c.chosen
		keys, sort, label := s.keys(), "", ""
		if keys.Sort != nil {
			sort = keys.Sort.Name
		}
		if index := s.chosenIndex(); index != nil {
			label = index.label()
		}
		if keys.Partition.Name != c.partition || sort != c.sort || label != c.label || p.writable() != c.writable {
			t.Errorf("%q has the keys %s and %q, the label %q, writable %v", c.chosen, keys.Partition.Name, sort, label, p.writable())
		}
	}
}

func TestPagesBeginAfterTheOnesBefore(t *testing.T) {
	if starts := pageStarts(3, 50); len(starts) != 3 || starts[0] != "50" || starts[2] != "150" {
		t.Errorf("the pages begin at %v", starts)
	}
}

func TestDynamoURLTellsTheRegion(t *testing.T) {
	kind := kindByProfile(dynamoStore)
	parsed, err := parseConnectionURL("https://dynamodb.eu-central-1.amazonaws.com", kind)
	if err != nil || parsed.database != "eu-central-1" || parsed.port != 443 {
		t.Errorf("the URL gives region %q and port %d: %v", parsed.database, parsed.port, err)
	}
	config := connectionConfig{Username: " key "}
	if problem := config.completeDynamo(); problem == "" || config.Database != dynamoRegion || config.Username != "key" {
		t.Errorf("a connection without a secret is %+v, problem %q", config.Database, problem)
	}
}
