package main

import (
	"errors"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// The addresses of message queues, read as kafkaBootstrapServers.ts, mqKafkaConnection.ts,
// rabbitmqAddresses.ts and rocketmqNamesrv.ts do.

// mqTarget is the server a connection is listed with.
type mqTarget struct {
	host string
	port int
	tls  bool
}

var (
	mqSeparators     = regexp.MustCompile(`[\s,;，；]+`)
	kafkaScheme      = regexp.MustCompile(`(?i)^([a-z][a-z0-9_-]*)://(.+)$`)
	kafkaAddress     = regexp.MustCompile(`(?i)^(?:\[([0-9a-z%._:-]+)\]|([0-9a-z%._-]+)):(\d+)$`)
	zooKeeperScheme  = regexp.MustCompile(`(?i)^zookeeper://`)
	zooKeeperAddress = regexp.MustCompile(`^(?:\[[^\]]+\]|[^:\s/?#]+):(\d+)$`)
	proxyAddress     = regexp.MustCompile(`^(\[[^\]]+\]|[^\s:/,;@?#]+):(\d+)$`)
)

// mqServers are the addresses of a list.
func mqServers(text string) []string {
	return lines(mqSeparators.Split(text, -1))
}

func mqPort(text string) (int, bool) {
	port, err := strconv.ParseUint(text, 10, 16)
	return int(port), err == nil && port > 0
}

// kafkaServers reads the servers of Kafka. Each can name the protocol as a scheme.
func kafkaServers(text string) (servers, protocol string, first mqTarget, err error) {
	found := mqServers(text)
	if len(found) == 0 {
		return "", "", mqTarget{}, errors.New("Kafka bootstrap servers are required")
	}
	for i, server := range found {
		if parts := kafkaScheme.FindStringSubmatch(server); parts != nil {
			own := strings.ToUpper(parts[1])
			if !mqSecurityProtocols.options().offers(own) {
				return "", "", mqTarget{}, errors.New("Kafka bootstrap server protocol is invalid")
			}
			if protocol != "" && protocol != own {
				return "", "", mqTarget{}, errors.New("Kafka bootstrap servers must use one security protocol")
			}
			protocol, found[i] = own, parts[2]
		} else if strings.Contains(server, "://") {
			return "", "", mqTarget{}, errors.New("Kafka bootstrap server protocol is invalid")
		}
		if !strings.Contains(found[i], ":") {
			return "", "", mqTarget{}, errors.New("Kafka bootstrap servers must be host:port values")
		}
		parts := kafkaAddress.FindStringSubmatch(found[i])
		if parts == nil || parts[1] != "" && !strings.Contains(parts[1], ":") {
			return "", "", mqTarget{}, errors.New("Kafka bootstrap servers are invalid")
		}
		port, ok := mqPort(parts[3])
		if !ok {
			return "", "", mqTarget{}, errors.New("Kafka bootstrap servers are invalid")
		}
		if i == 0 {
			first = mqTarget{host: parts[1] + parts[2], port: port}
		}
	}
	return strings.Join(found, ","), protocol, first, nil
}

// zooKeeperServers reads the servers of ZooKeeper. The last can have a path that holds
// what belongs to Kafka.
func zooKeeperServers(text string) (servers string, first mqTarget, err error) {
	var found []string
	for _, server := range regexp.MustCompile(`[\n,;]+`).Split(text, -1) {
		if server = zooKeeperScheme.ReplaceAllString(strings.TrimSpace(server), ""); server != "" {
			found = append(found, server)
		}
	}
	if len(found) == 0 {
		return "", mqTarget{}, errors.New("Kafka ZooKeeper servers are required")
	}
	invalid := errors.New("Kafka ZooKeeper servers are invalid")
	servers = strings.Join(found, ",")
	ensemble, path, _ := strings.Cut(servers, "/")
	if strings.HasPrefix(path, "/") || strings.Contains(path, "//") {
		return "", mqTarget{}, invalid
	}
	for i, server := range strings.Split(ensemble, ",") {
		parts := zooKeeperAddress.FindStringSubmatch(server)
		if parts == nil {
			return "", mqTarget{}, invalid
		}
		port, ok := mqPort(parts[1])
		if !ok {
			return "", mqTarget{}, invalid
		}
		if i == 0 {
			first = mqTarget{host: strings.Trim(strings.TrimSuffix(server, ":"+parts[1]), "[]"), port: port}
		}
	}
	return servers, first, nil
}

// rabbitServers reads the servers of RabbitMQ, whose port can be left out.
func rabbitServers(text string) (servers string, first mqTarget, err error) {
	found := mqServers(text)
	for i, server := range found {
		target, ok := rabbitServer(server)
		if !ok {
			return "", mqTarget{}, errors.New(tr("Enter RabbitMQ addresses as host:port (for example, 127.0.0.1:5672), without amqp://"))
		}
		if i == 0 {
			first = target
		}
		found[i] = net.JoinHostPort(target.host, strconv.Itoa(target.port))
	}
	if len(found) == 0 {
		return "", mqTarget{}, errors.New(tr("RabbitMQ addresses are required"))
	}
	return strings.Join(found, ","), first, nil
}

func rabbitServer(text string) (target mqTarget, ok bool) {
	target.port = 5672
	host, port, split := text, "", false
	if rest, bracketed := strings.CutPrefix(text, "["); bracketed {
		host, port, ok = strings.Cut(rest, "]")
		address, err := netip.ParseAddr(host)
		if !ok || err != nil || !address.Is6() {
			return target, false
		}
		if port, split = strings.CutPrefix(port, ":"); !split && port != "" {
			return target, false
		}
	} else if host, port, split = strings.Cut(text, ":"); host == "" || strings.ContainsAny(host, "[]/?#@%\\\u200b\u200c\u200d\ufeff") {
		return target, false
	}
	if target.host = host; split {
		target.port, ok = mqPort(port)
		return target, ok
	}
	return target, true
}

// nameServers reads the name servers of RocketMQ. problem says what is wrong with them.
func nameServers(text string) (servers string, first mqTarget, problem string) {
	found := mqServers(text)
	if len(found) == 0 {
		return "", mqTarget{}, tr("RocketMQ NameServer address is required")
	}
	for i, server := range found {
		host, port, err := net.SplitHostPort(server)
		number, ok := mqPort(port)
		if err != nil || !ok || host == "" || strings.ContainsAny(server, `/?#@\`) {
			return "", mqTarget{}, trf("Address %d is invalid. Enter a host and port (1–65535) without a scheme or path. Separate addresses with semicolons, e.g. ns1:9876;[::1]:9876.", i+1)
		}
		if i == 0 {
			first = mqTarget{host: host, port: number}
		}
	}
	return strings.Join(found, ";"), first, ""
}

// rocketProxy reads the address of a proxy of RocketMQ.
func rocketProxy(text string) (endpoint string, target mqTarget, err error) {
	endpoint = strings.TrimSpace(text)
	parts := proxyAddress.FindStringSubmatch(endpoint)
	if parts == nil {
		return "", target, errors.New("RocketMQ Proxy endpoint must be host:port")
	}
	port, ok := mqPort(parts[2])
	if !ok {
		return "", target, errors.New("RocketMQ Proxy endpoint is invalid")
	}
	return endpoint, mqTarget{host: strings.Trim(parts[1], "[]"), port: port}, nil
}

// pulsarAdmin reads the URL of the administration of Pulsar.
func pulsarAdmin(text string) (target mqTarget, err error) {
	parsed, err := url.Parse(text)
	if err != nil || parsed.Scheme == "" || parsed.Hostname() == "" {
		return target, errors.New(tr("MQ Admin URL is invalid"))
	}
	target = mqTarget{host: parsed.Hostname(), port: 8080, tls: parsed.Scheme == "https"}
	if target.tls {
		target.port = 443
	}
	if port, ok := mqPort(parsed.Port()); ok {
		target.port = port
	}
	return target, nil
}
