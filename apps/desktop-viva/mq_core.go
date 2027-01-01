package main

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"time"
)

// What mq.rs answers about a message queue. The names are those of types/mq.ts.

// mqLook is what a connection says about its queue before it is asked.
type mqLook struct {
	System      string `json:"system"`
	VirtualHost string `json:"virtualHost"`
	Cluster     string `json:"cluster"`
	NameServers string `json:"nameServers"`
	Proxied     bool   `json:"proxied"`
	Managed     bool   `json:"managed"`
}

func (c *connection) mqLook() mqLook {
	look := mqLook{System: c.DriverProfile}
	_ = json.Unmarshal([]byte(c.Mq), &look)
	if look.System == "" || look.System == "mq" {
		look.System = pulsarQueue
	}
	return look
}

// flat reports whether the system has neither tenants nor namespaces.
func (l mqLook) flat() bool { return l.System == kafkaQueue || l.System == rocketQueue }

const (
	mqFlatPlace    = "_flat_mq"
	rabbitTenant   = "_rabbitmq"
	rabbitAllHosts = "*" // of a list, but never of a change
)

type mqAbilities struct {
	ListTopics         bool `json:"supportsListTopics"`
	CreateTopic        bool `json:"supportsCreateTopic"`
	DeleteTopic        bool `json:"supportsDeleteTopic"`
	TopicStats         bool `json:"supportsTopicStats"`
	BrokerAdmin        bool `json:"supportsBrokerAdmin"`
	ProducerListing    bool `json:"supportsProducerListing"`
	Tenants            bool `json:"supportsTenants"`
	Namespaces         bool `json:"supportsNamespaces"`
	PartitionedTopics  bool `json:"supportsPartitionedTopics"`
	Subscriptions      bool `json:"supportsSubscriptions"`
	CreateSubscription bool `json:"supportsCreateSubscription"`
	ResetCursor        bool `json:"supportsResetCursor"`
	SkipMessages       bool `json:"supportsSkipMessages"`
	ClearBacklog       bool `json:"supportsClearBacklog"`
	PeekMessages       bool `json:"supportsPeekMessages"`
	ExpireMessages     bool `json:"supportsExpireMessages"`
	RateLimits         bool `json:"supportsRateLimits"`
	BacklogQuota       bool `json:"supportsBacklogQuota"`
	Retention          bool `json:"supportsRetention"`
	Permissions        bool `json:"supportsPermissions"`
	RawAPI             bool `json:"supportsRawAdminApi"`
	SendMessage        bool `json:"supportsSendMessage"`
	MessageQuery       bool `json:"supportsMessageQuery"`
	MessageTrace       bool `json:"supportsMessageTrace"`
	Exchanges          bool `json:"supportsExchanges"`
	ClientConnections  bool `json:"supportsClientConnections"`
	UserPermissions    bool `json:"supportsUserPermissions"`
	Policies           bool `json:"supportsPolicies"`
	ClusterMonitoring  bool `json:"supportsClusterMonitoring"`
}

// usualAbilities are what a system is taken to do until it has answered.
func (l mqLook) usualAbilities() mqAbilities {
	can := mqAbilities{
		ListTopics: true, CreateTopic: true, DeleteTopic: true, TopicStats: true, BrokerAdmin: true, ProducerListing: true,
		PartitionedTopics: true, Subscriptions: true, ResetCursor: true, ClearBacklog: true, PeekMessages: true,
		Permissions: true, SendMessage: true,
	}
	switch {
	case l.System == kafkaQueue:
		can.Retention = true
	case l.System == rocketQueue && l.Proxied:
		can = mqAbilities{SendMessage: true}
	case l.System == rocketQueue:
		can.MessageQuery, can.MessageTrace = true, true
	case l.System == rabbitQueue:
		can.PartitionedTopics, can.ResetCursor, can.Permissions = false, false, false
		can.Namespaces, can.Exchanges, can.ClientConnections, can.UserPermissions, can.Policies, can.ClusterMonitoring = true, true, true, true, true, true
	default:
		can.Tenants, can.Namespaces, can.CreateSubscription, can.SkipMessages, can.ExpireMessages = true, true, true, true, true
		can.RateLimits, can.BacklogQuota, can.Retention, can.RawAPI, can.SendMessage = true, true, true, true, false
	}
	return can
}

type mqInfo struct {
	System    string          `json:"systemKind"`
	Version   string          `json:"serverVersion"`
	Abilities json.RawMessage `json:"capabilities"` // over the usual ones
	Extra     map[string]any  `json:"extra"`
}

type mqTopic struct {
	Name        string         `json:"name"`
	Short       string         `json:"shortName"`
	Partitioned bool           `json:"partitioned"`
	Partitions  int            `json:"partitions,omitempty"`
	Persistent  bool           `json:"persistent"`
	Internal    bool           `json:"internal,omitempty"`
	MessageType string         `json:"messageType,omitempty"`
	Namespace   string         `json:"namespace,omitempty"`
	Messages    *int64         `json:"messageCount,omitempty"`
	Ready       *int64         `json:"messagesReady,omitempty"`
	Unacked     *int64         `json:"messagesUnacked,omitempty"`
	AutoDelete  *bool          `json:"autoDelete,omitempty"`
	Exclusive   *bool          `json:"exclusive,omitempty"`
	State       string         `json:"state,omitempty"`
	QueueType   string         `json:"queueType,omitempty"`
	Arguments   map[string]any `json:"arguments,omitempty"`
	Consumers   *int64         `json:"consumerCount,omitempty"`
	PublishRate *float64       `json:"publishRate,omitempty"`
	DeliverRate *float64       `json:"deliverRate,omitempty"`
	AckRate     *float64       `json:"ackRate,omitempty"`
}

// mqPlace is a namespace, which every topic is in.
type mqPlace struct {
	Tenant    string `json:"tenant"`
	Namespace string `json:"namespace"`
}

type mqTopicRef struct {
	mqPlace
	Topic       string            `json:"topic"`
	Persistent  bool              `json:"persistent"`
	Partitioned *bool             `json:"partitioned,omitempty"`
	Replicas    int               `json:"replicationFactor,omitempty"`
	Configs     map[string]string `json:"kafkaConfigs,omitempty"`
	MessageType string            `json:"messageType,omitempty"`
	Broker      string            `json:"brokerName,omitempty"`
	ReadQueues  int               `json:"readQueueNums,omitempty"`
	WriteQueues int               `json:"writeQueueNums,omitempty"`
	Perm        int               `json:"perm,omitempty"`
}

type mqSubscription struct {
	Name      string       `json:"name"`
	Type      string       `json:"subType"`
	Backlog   int64        `json:"msgBacklog"`
	RateOut   float64      `json:"msgRateOut"`
	BytesOut  float64      `json:"msgThroughputOut"`
	Consumers []mqConsumer `json:"consumers"`
	Topics    []string     `json:"topics"`
	Online    *int         `json:"onlineMembers"`
	GroupType string       `json:"consumerGroupType"`
	Model     string       `json:"messageModel"`
	NoBacklog bool         `json:"backlogUnavailable"`
}

type mqConsumer struct {
	Name     string  `json:"consumerName"`
	RateOut  float64 `json:"msgRateOut"`
	BytesOut float64 `json:"msgThroughputOut"`
	Permits  int64   `json:"availablePermits"`
	Address  string  `json:"address"`
	Version  string  `json:"clientVersion"`
}

type mqProducer struct {
	ID      int64   `json:"producerId"`
	Name    string  `json:"producerName"`
	RateIn  float64 `json:"msgRateIn"`
	BytesIn float64 `json:"msgThroughputIn"`
	Address string  `json:"address"`
	Version string  `json:"clientVersion"`
}

type mqTopicStats struct {
	RateIn        float64         `json:"msgRateIn"`
	RateOut       float64         `json:"msgRateOut"`
	BytesIn       float64         `json:"msgThroughputIn"`
	BytesOut      float64         `json:"msgThroughputOut"`
	Storage       float64         `json:"storageSize"`
	BacklogSize   float64         `json:"backlogSize"`
	Published     int64           `json:"msgInCounter"`
	Consumed      int64           `json:"msgOutCounter"`
	Subscriptions int             `json:"subscriptionCount"`
	Producers     int             `json:"producerCount"`
	NoRates       bool            `json:"ratesUnavailable"`
	Raw           json.RawMessage `json:"raw"`
}

// kafkaTopicStats is the raw answer about a topic of Kafka. RocketMQ has the same one with
// the broker of each queue.
type kafkaTopicStats struct {
	Count      *int             `json:"partitions"`
	Replicas   *int             `json:"replicationFactor"`
	Messages   *int64           `json:"totalMessages"`
	Partitions []kafkaPartition `json:"partitionStats"`
}

type kafkaPartition struct {
	ID       int    `json:"partition"`
	Broker   string `json:"brokerName"`
	Begin    int64  `json:"beginOffset"`
	End      int64  `json:"endOffset"`
	Messages int64  `json:"messageCount"`
	Leader   *int   `json:"leader"`
	Replicas []int  `json:"replicas"`
	InSync   []int  `json:"isr"`
}

func (p *kafkaPartition) leader() int {
	if p.Leader == nil {
		return -1
	}
	return *p.Leader
}

// lagging reports whether a replica is behind the leader.
func (p *kafkaPartition) lagging() bool {
	return len(p.Replicas) > 0 && len(p.InSync) < len(p.Replicas)
}

func mqNumber(n int64) string { return groupDigits(strconv.FormatInt(n, 10)) }

// groupDigits sets the thousands of a number apart.
func groupDigits(digits string) string {
	sign := ""
	if strings.HasPrefix(digits, "-") {
		sign, digits = "-", digits[1:]
	}
	var out strings.Builder
	for i, digit := range digits {
		if i > 0 && (len(digits)-i)%3 == 0 {
			out.WriteByte(',')
		}
		out.WriteRune(digit)
	}
	return sign + out.String()
}

func mqOptional(n *int64) string {
	if n == nil {
		return "-"
	}
	return mqNumber(*n)
}

func mqList(numbers []int) string {
	texts := make([]string, len(numbers))
	for i, n := range numbers {
		texts[i] = strconv.Itoa(n)
	}
	return orDash(strings.Join(texts, ", "))
}

func orDash(text string) string { return firstText(text, "-") }

// mqRoughCount is a number of messages in few letters: 12k.
func mqRoughCount(n int64) string {
	if n < 10_000 {
		return strconv.FormatInt(n, 10)
	}
	units, divisor, unit := []string{"k", "M", "B", "T", "P", "E"}, 1e3, 0
	// It goes on where rounding would make it 1000k.
	for unit < len(units)-1 && float64(n) >= divisor*999.5 {
		unit, divisor = unit+1, divisor*1e3
	}
	value := math.Round(float64(n) / divisor)
	if float64(n) < 10*divisor {
		value = math.Round(float64(n)/(divisor/10)) / 10
	}
	return strconv.FormatFloat(value, 'f', -1, 64) + units[unit]
}

func mqBytes(size float64) string {
	if size <= 0 {
		return "0 B"
	}
	units := []string{"B", "KB", "MB", "GB", "TB"}
	unit := max(min(int(math.Log(size)/math.Log(1024)), len(units)-1), 0)
	return strconv.FormatFloat(math.Round(size/math.Pow(1024, float64(unit))*100)/100, 'f', -1, 64) + " " + units[unit]
}

// mqTime is a time as the systems tell it: in milliseconds, or as text.
func mqTime(text string) string {
	if text == "" {
		return "-"
	}
	ms, err := strconv.ParseFloat(text, 64)
	if err != nil {
		return text
	}
	return time.UnixMilli(int64(ms)).Format("2006-01-02 15:04:05")
}
