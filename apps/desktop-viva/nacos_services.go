package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"math"
	"net/netip"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/vivaui/viva/ui"
)

// nacosService is a service as the list has it. What a server does not tell is nil.
type nacosService struct {
	Name     string `json:"serviceName"`
	Group    string `json:"groupName,omitempty"`
	Clusters *int   `json:"clusterCount,omitempty"`
	Count    *int   `json:"ipCount,omitempty"`
	Healthy  *int   `json:"healthyInstanceCount,omitempty"`
	Trigger  string `json:"triggerFlag,omitempty"`
}

// serviceKey compares services within a namespace.
type serviceKey struct{ group, name string }

func (s *nacosService) key() serviceKey {
	return serviceKey{cmp.Or(s.Group, defaultNacosGroup), s.Name}
}

// nacosServiceRequest names a service or what it is to become.
type nacosServiceRequest struct {
	Namespace string          `json:"namespace,omitempty"`
	Name      string          `json:"serviceName,omitempty"`
	Group     string          `json:"groupName,omitempty"`
	Page      int             `json:"pageNo,omitempty"`
	Size      int             `json:"pageSize,omitempty"`
	Metadata  json.RawMessage `json:"metadata,omitempty"`
	Threshold *float64        `json:"protectThreshold,omitempty"`
	Selector  json.RawMessage `json:"selector,omitempty"`
}

type nacosServiceDetail struct {
	Name      string          `json:"serviceName"`
	Group     string          `json:"groupName"`
	Metadata  json.RawMessage `json:"metadata"`
	Threshold *float64        `json:"protectThreshold"`
	Selector  json.RawMessage `json:"selector"`
	Ephemeral *bool           `json:"ephemeral"`
}

type nacosInstance struct {
	IP        string          `json:"ip"`
	Port      int             `json:"port"`
	Service   string          `json:"serviceName,omitempty"`
	Cluster   string          `json:"clusterName,omitempty"`
	Group     string          `json:"groupName,omitempty"`
	Healthy   *bool           `json:"healthy,omitempty"`
	Enabled   *bool           `json:"enabled,omitempty"`
	Ephemeral *bool           `json:"ephemeral,omitempty"`
	Weight    *float64        `json:"weight,omitempty"`
	Metadata  json.RawMessage `json:"metadata,omitempty"`
}

func (i *nacosInstance) cluster() string { return cmp.Or(i.Cluster, "DEFAULT") }

func (i *nacosInstance) weight() float64 {
	if i.Weight == nil {
		return 1
	}
	return *i.Weight
}

// nacosInstanceRef names an instance for the server.
type nacosInstanceRef struct {
	Namespace string `json:"namespace,omitempty"`
	Service   string `json:"serviceName"`
	Group     string `json:"groupName,omitempty"`
	IP        string `json:"ip"`
	Port      int    `json:"port"`
	Cluster   string `json:"clusterName,omitempty"`
	Ephemeral *bool  `json:"ephemeral,omitempty"`
}

// instanceKey compares instances within a service.
type instanceKey struct {
	ip, cluster, lifetime string
	port                  int
}

func (r *nacosInstanceRef) key() instanceKey {
	return instanceKey{r.IP, cmp.Or(r.Cluster, "DEFAULT"), told(r.Ephemeral), r.Port}
}

func (i *nacosInstance) key() instanceKey {
	return instanceKey{i.IP, i.cluster(), told(i.Ephemeral), i.Port}
}

func told(fact *bool) string {
	if fact == nil {
		return "unknown"
	}
	return strconv.FormatBool(*fact)
}

func isFalse(fact *bool) bool { return fact != nil && !*fact }
func isTrue(fact *bool) bool  { return fact != nil && *fact }

// nacosInstancePatch is what changes about an instance.
type nacosInstancePatch struct {
	Healthy  *bool           `json:"healthy,omitempty"`
	Enabled  *bool           `json:"enabled,omitempty"`
	Weight   *float64        `json:"weight,omitempty"`
	Metadata json.RawMessage `json:"metadata,omitempty"`
}

func (p *nacosInstancePatch) apply(i *nacosInstance) {
	if p.Healthy != nil {
		i.Healthy = p.Healthy
	}
	if p.Enabled != nil {
		i.Enabled = p.Enabled
	}
	if p.Weight != nil {
		i.Weight = p.Weight
	}
	if p.Metadata != nil {
		i.Metadata = p.Metadata
	}
}

// whole is the patch with what the instance has beside it. Nacos 2 takes what an update
// leaves out as its default: another weight would bring an instance online, and lose its
// metadata.
func (p nacosInstancePatch) whole(i *nacosInstance) nacosInstancePatch {
	if p.Enabled == nil {
		p.Enabled = i.Enabled
	}
	if p.Weight == nil {
		p.Weight = i.Weight
	}
	if p.Metadata == nil && !sameObject(i.Metadata, nil) {
		p.Metadata = i.Metadata
	}
	return p
}

// done reports whether the server has an instance as the patch wants it.
func (p *nacosInstancePatch) done(i *nacosInstance) bool {
	same := func(want, is *bool) bool { return want == nil || is != nil && *want == *is }
	return same(p.Healthy, i.Healthy) && same(p.Enabled, i.Enabled) && sameNumber(p.Weight, i.Weight) &&
		(p.Metadata == nil || sameObject(p.Metadata, i.Metadata))
}

func sameNumber(want, is *float64) bool {
	return want == nil || is != nil && math.Abs(*want-*is) <= 1e-6
}

// sameObject compares two objects in JSON, where none is the same as an empty one.
func sameObject(a, b json.RawMessage) bool {
	value := func(text json.RawMessage) any {
		var value any
		if json.Unmarshal(text, &value) != nil || value == nil {
			return map[string]any{}
		}
		return value
	}
	return reflect.DeepEqual(value(a), value(b))
}

// plainSelector is a selector without those that say that there is none.
func plainSelector(text json.RawMessage) json.RawMessage {
	var selector struct {
		Type    string `json:"type"`
		Context string `json:"contextType"`
	}
	_ = json.Unmarshal(text, &selector) // another shape is compared as it is
	if kind := strings.ToLower(selector.Type); kind == "none" || kind == "noneselector" || strings.EqualFold(selector.Context, "none") {
		return nil
	}
	return text
}

// has reports whether the server has a service as the request wants it.
func (r *nacosServiceRequest) has(detail *nacosServiceDetail) bool {
	return sameObject(r.Metadata, detail.Metadata) && sameNumber(r.Threshold, detail.Threshold) && sameObject(plainSelector(r.Selector), plainSelector(detail.Selector))
}

// objectIn reads a field that has to hold an object in JSON, in which name is its label.
func objectIn(text, name string) (json.RawMessage, error) {
	text = cmp.Or(strings.TrimSpace(text), "{}")
	var value any
	if err := json.Unmarshal([]byte(text), &value); err != nil {
		return nil, err
	}
	if _, ok := value.(map[string]any); !ok {
		return nil, errors.New(tr(name) + tr(" must be a JSON object."))
	}
	return json.RawMessage(text), nil
}

// objectLines is an object in JSON, indented for reading.
func objectLines(text json.RawMessage) string {
	if sameObject(text, nil) {
		return "{}"
	}
	if lines, ok := indented(string(text)); ok {
		return lines
	}
	return string(text)
}

// shownInstances are the instances of some clusters, or of all, always in the same order:
// the server changes it as it likes.
func shownInstances(instances []nacosInstance, filter string) []nacosInstance {
	var clusters []string
	for _, name := range strings.Split(filter, ",") {
		if name = strings.TrimSpace(name); name != "" {
			clusters = append(clusters, name)
		}
	}
	shown := slices.DeleteFunc(slices.Clone(instances), func(i nacosInstance) bool {
		return len(clusters) > 0 && !slices.Contains(clusters, i.cluster())
	})
	slices.SortStableFunc(shown, func(a, b nacosInstance) int {
		order := 0
		left, e1 := netip.ParseAddr(a.IP)
		right, e2 := netip.ParseAddr(b.IP)
		if e1 == nil && e2 == nil {
			order = left.Compare(right)
		}
		return cmp.Or(order, cmp.Compare(a.IP, b.IP), cmp.Compare(a.Port, b.Port), cmp.Compare(a.cluster(), b.cluster()), cmp.Compare(told(a.Ephemeral), told(b.Ephemeral)))
	})
	return shown
}

// nacosServices are the services of a namespace with the instances of the one chosen.
type nacosServices struct {
	console     *nacosConsole
	name, group ui.Field
	seeking     bool // the search takes the keyboard in the next paint

	page    int
	total   int
	items   []nacosService
	loading bool
	failure string
	loads   int
	list    ui.ListState

	chosen   *nacosService
	detail   *nacosServiceDetail
	reading  bool
	problem  string // about the detail
	expanded bool
	asks     int // tells replies for this service from those for another
	changes  int // counts what was sent, to follow only the last of it

	instances []nacosInstance
	listing   bool
	trouble   string // about the instances
	cluster   string // as it is typed
	filter    string // as it was applied
	busy      map[instanceKey]bool
	weights   map[instanceKey]string // that were typed and not stored
	unfolded  map[instanceKey]bool   // whose metadata show

	room     float32
	form     *serviceForm
	instance *instanceForm
	facts    *nacosInstance // whose metadata show as a table
}

const nacosServicePage = 20

func (s *nacosServices) init(p *nacosConsole) { s.console, s.page = p, 1 }

// can is what the server lets be done. Until it has told, services can be listed.
func (s *nacosServices) can() nacosServing {
	if s.console.info == nil {
		return nacosServing{List: nacosCapability{Supported: true}, Instances: nacosCapability{Supported: true}}
	}
	return s.console.info.Capabilities.Services
}

func (s *nacosServices) load(page int) {
	p := s.console
	if !s.can().List.Supported {
		return
	}
	s.loads++
	load := s.loads
	s.loading, s.failure, s.page = true, "", page
	query := nacosServiceRequest{Namespace: p.at.Database, Name: strings.TrimSpace(s.name.Text()), Group: strings.TrimSpace(s.group.Text()), Page: page, Size: nacosServicePage}
	askNacos(p.workspace, "services", p.at.ConnectionID, query, func(found nacosPage[nacosService], err error) {
		if s.loads != load {
			return
		}
		if s.loading = false; err != nil {
			s.failure = err.Error()
			return
		}
		s.items, s.total = found.Items, found.Total
		for i := range s.items {
			if s.chosen != nil && s.items[i].key() == s.chosen.key() {
				chosen := s.items[i]
				s.chosen = &chosen
			}
		}
	})
}

func (s *nacosServices) choose(service nacosService) {
	s.asks++
	s.changes++
	s.chosen, s.detail, s.problem, s.instances, s.trouble = &service, nil, "", nil, ""
	s.busy, s.weights, s.unfolded = map[instanceKey]bool{}, map[instanceKey]string{}, map[instanceKey]bool{}
	s.readDetail()
	s.readInstances()
}

func (s *nacosServices) request(service *nacosService) nacosServiceRequest {
	return nacosServiceRequest{Namespace: s.console.at.Database, Name: service.Name, Group: firstText(service.Group, strings.TrimSpace(s.group.Text()))}
}

func (s *nacosServices) readDetail() {
	p := s.console
	if s.chosen == nil || !s.can().Get.Supported {
		return
	}
	asks := s.asks
	s.reading, s.problem = true, ""
	askNacos(p.workspace, "service", p.at.ConnectionID, s.request(s.chosen), func(detail nacosServiceDetail, err error) {
		if s.asks != asks {
			return
		}
		if s.reading = false; err != nil {
			s.problem = err.Error()
			return
		}
		s.detail = &detail
	})
}

func (s *nacosServices) readInstances() {
	p := s.console
	if s.chosen == nil {
		return
	}
	if can := s.can().Instances; !can.Supported {
		s.trouble = can.why()
		return
	}
	asks := s.asks
	s.changes++ // a change that is followed reads an older list
	s.listing, s.trouble = true, ""
	askNacos(p.workspace, "instances", p.at.ConnectionID, s.request(s.chosen), func(instances []nacosInstance, err error) {
		if s.asks != asks {
			return
		}
		if s.listing = false; err != nil {
			p.failed(err, func(message string) { s.trouble = message }, s.readInstances)
			return
		}
		s.instances = instances
	})
}

func (s *nacosServices) refresh() {
	s.readDetail()
	s.readInstances()
	s.load(s.page)
}

// The server takes a moment until it lists what was changed. It is asked again after these.
var nacosDelays = []time.Duration{0, 250 * time.Millisecond, 750 * time.Millisecond}

// followNacos asks until a reply matches and hands it to then, or tells it that none did. It
// stops when still says that nobody waits for it any more.
func followNacos[T any](p *nacosConsole, method string, body any, still func() bool, matches func(T) bool, then func(reply T, ok bool)) {
	var attempt func(int)
	attempt = func(i int) {
		if i == len(nacosDelays) {
			var none T
			then(none, false)
			return
		}
		p.after(nacosDelays[i], func() {
			if !still() {
				return
			}
			askNacos(p.workspace, method, p.at.ConnectionID, body, func(reply T, err error) {
				switch {
				case !still():
				case err == nil && matches(reply):
					then(reply, true)
				default:
					attempt(i + 1)
				}
			})
		})
	}
	attempt(0)
}

// following returns a function that reports whether the change made now is still the last.
func (s *nacosServices) following() func() bool {
	s.changes++
	changes := s.changes
	return func() bool { return s.changes == changes }
}

func (s *nacosServices) remove(service nacosService) {
	p := s.console
	askNacos(p.workspace, "instances", p.at.ConnectionID, s.request(&service), func(instances []nacosInstance, err error) {
		switch {
		case err != nil:
			s.trouble = err.Error()
		case len(instances) > 0:
			s.trouble = tr("The service still contains instances and cannot be deleted.")
		default:
			key := service.key()
			p.workspace.askNacosLoss(p.at, redisQuestion{
				title: "Delete Nacos service", message: "Delete this empty service? This action cannot be undone.", details: key.group + "@@" + key.name, action: "Delete",
				proceed: func() { s.delete(service) },
			})
		}
	})
}

func (s *nacosServices) delete(service nacosService) {
	p, key := s.console, service.key()
	askNacos(p.workspace, "deleteService", p.at.ConnectionID, s.request(&service), func(_ done, err error) {
		if err != nil {
			s.failure = err.Error()
			return
		}
		s.items = slices.DeleteFunc(s.items, func(item nacosService) bool { return item.key() == key })
		if s.chosen != nil && s.chosen.key() == key {
			s.asks++
			s.chosen, s.detail, s.instances, s.problem, s.trouble = nil, nil, nil, "", ""
		}
		query := nacosServiceRequest{Namespace: p.at.Database, Name: key.name, Group: key.group, Page: 1, Size: nacosServicePage}
		followNacos(p, "services", query, s.following(), func(found nacosPage[nacosService]) bool {
			return !slices.ContainsFunc(found.Items, func(item nacosService) bool { return item.key() == key })
		}, func(_ nacosPage[nacosService], ok bool) {
			if ok {
				s.load(1)
			} else {
				s.failure = tr("Service deletion was submitted, but Nacos still returns the service. Reload and confirm.")
			}
		})
	})
}

func (s *nacosServices) ref(i *nacosInstance) nacosInstanceRef {
	return nacosInstanceRef{
		Namespace: s.console.at.Database, Service: s.chosen.Name, Group: firstText(i.Group, s.chosen.Group, strings.TrimSpace(s.group.Text())),
		IP: i.IP, Port: i.Port, Cluster: i.Cluster, Ephemeral: i.Ephemeral,
	}
}

// change asks before it changes an instance.
func (s *nacosServices) change(i nacosInstance, patch nacosInstancePatch) {
	if patch.Weight != nil && *patch.Weight < 0 {
		s.trouble = tr("Weight must be a finite number greater than or equal to 0.")
		return
	}
	ref := s.ref(&i)
	lines := []string{"namespace=" + publicNamespace(ref.Namespace), "serviceName=" + ref.Service, "group=" + cmp.Or(ref.Group, defaultNacosGroup),
		"instance=" + ref.IP + ":" + strconv.Itoa(ref.Port), "cluster=" + i.cluster(), "ephemeral=" + told(ref.Ephemeral)}
	title, action := tr("Update Nacos instance"), "Confirm"
	if patch.Enabled != nil {
		lines = append(lines, "targetEnabled="+told(patch.Enabled))
		action = onlineLabel(*patch.Enabled)
		title = trf("Update Nacos instance: %s", tr(action))
	}
	if patch.Healthy != nil {
		lines = append(lines, "targetHealthy="+told(patch.Healthy))
	}
	if patch.Weight != nil {
		lines = append(lines, "targetWeight="+shortNumber(*patch.Weight))
	}
	if patch.Metadata != nil {
		lines = append(lines, "targetMetadata="+string(patch.Metadata))
	}
	s.console.workspace.askNacosLoss(s.console.at, redisQuestion{
		title: title, message: "Confirm the target service instance state.", details: strings.Join(lines, "\n"), action: action,
		proceed: func() { s.store(ref, patch, patch.whole(&i)) },
	})
}

func onlineLabel(enabled bool) string {
	if enabled {
		return "Online"
	}
	return "Offline"
}

func shortNumber(number float64) string { return strconv.FormatFloat(number, 'f', -1, 64) }

func (s *nacosServices) query(ref nacosInstanceRef) nacosServiceRequest {
	return nacosServiceRequest{Namespace: ref.Namespace, Name: ref.Service, Group: ref.Group}
}

// store sends whole, of which patch is what the user changed.
func (s *nacosServices) store(ref nacosInstanceRef, patch, whole nacosInstancePatch) {
	p, asks, key := s.console, s.asks, ref.key()
	s.busy[key] = true
	request := struct {
		Target nacosInstanceRef   `json:"target"`
		Patch  nacosInstancePatch `json:"patch"`
	}{ref, whole}
	still := s.following()
	askNacos(p.workspace, "updateInstance", p.at.ConnectionID, request, func(_ done, err error) {
		if s.asks != asks {
			return
		}
		if delete(s.busy, key); err != nil {
			s.trouble = err.Error()
			return
		}
		if patch.Weight != nil {
			delete(s.weights, key)
		}
		for i := range s.instances {
			if s.instances[i].key() == key {
				patch.apply(&s.instances[i])
			}
		}
		followNacos(p, "instances", s.query(ref), still, func(instances []nacosInstance) bool {
			return slices.ContainsFunc(instances, func(i nacosInstance) bool { return i.key() == key && patch.done(&i) })
		}, func(instances []nacosInstance, ok bool) {
			if !ok {
				s.trouble = tr("The instance update was submitted, but Nacos has not returned the new state. Refresh to check the server state.")
				return
			}
			s.instances = instances
			s.load(s.page)
		})
	})
}

// followPresence waits until the server lists an instance, or does not any more.
func (s *nacosServices) followPresence(ref nacosInstanceRef, there bool, warning string) {
	key := ref.key()
	followNacos(s.console, "instances", s.query(ref), s.following(), func(instances []nacosInstance) bool {
		return slices.ContainsFunc(instances, func(i nacosInstance) bool { return i.key() == key }) == there
	}, func(instances []nacosInstance, ok bool) {
		if !ok {
			s.trouble = tr(warning)
			return
		}
		s.instances, s.trouble = instances, ""
		s.load(s.page)
	})
}

func (s *nacosServices) deregister(i nacosInstance) {
	p, ref := s.console, s.ref(&i)
	key := ref.key()
	lifetime := "Unknown instance type"
	switch {
	case isTrue(i.Ephemeral):
		lifetime = "Ephemeral instance"
	case isFalse(i.Ephemeral):
		lifetime = "Persistent instance"
	}
	details := trf("Namespace: %s\nService: %s\nAddress: %s:%s\nCluster: %s\nType: %s", publicNamespace(ref.Namespace), cmp.Or(ref.Group, defaultNacosGroup)+"@@"+ref.Service, ref.IP, strconv.Itoa(ref.Port), i.cluster(), tr(lifetime))
	p.workspace.askNacosLoss(p.at, redisQuestion{
		title: "Deregister Nacos instance", message: "Deregister this instance from the current service?", details: details, action: "Deregister",
		proceed: func() {
			asks := s.asks
			s.busy[key] = true
			askNacos(p.workspace, "deregisterInstance", p.at.ConnectionID, ref, func(_ done, err error) {
				if s.asks != asks {
					return
				}
				if delete(s.busy, key); err != nil {
					s.trouble = err.Error()
					return
				}
				s.instances = slices.DeleteFunc(s.instances, func(i nacosInstance) bool { return i.key() == key })
				s.followPresence(ref, false, "Instance deregistration was submitted, but Nacos still returns the instance. Refresh to confirm.")
			})
		},
	})
}

// protected reports whether so few instances are healthy that the server hands out others too.
func (s *nacosServices) protected() bool {
	if s.chosen.Trigger == "true" {
		return true
	}
	if s.detail == nil || s.detail.Threshold == nil || *s.detail.Threshold <= 0 {
		return false
	}
	total, healthy, _ := s.counts()
	return total > 0 && float64(healthy)/float64(total) < *s.detail.Threshold
}

// counts are those of the server, or else of the instances that were read.
func (s *nacosServices) counts() (total, healthy, clusters int) {
	names := map[string]bool{}
	for i := range s.instances {
		names[s.instances[i].cluster()] = true
		if isTrue(s.instances[i].Healthy) {
			healthy++
		}
	}
	total, clusters = len(s.instances), len(names)
	for _, count := range []struct{ of, to *int }{{s.chosen.Count, &total}, {s.chosen.Healthy, &healthy}, {s.chosen.Clusters, &clusters}} {
		if count.of != nil {
			*count.to = *count.of
		}
	}
	return total, healthy, clusters
}

// writeNotice is why something cannot be changed here, or "".
func (s *nacosServices) writeNotice() string {
	if s.console.readOnly() {
		return tr("This connection is read-only; service and instance writes are disabled.")
	}
	can := s.can()
	for _, capability := range []nacosCapability{can.Create, can.Update, can.Delete, can.Instance, can.Register, can.Deregister} {
		if s.console.info != nil && !capability.Supported {
			return capability.why()
		}
	}
	return ""
}

// serviceForm creates a service or changes what it is like.
type serviceForm struct {
	editing   bool
	name      string
	group     string
	threshold string
	metadata  string
	selector  string
	busy      bool
	failure   string
}

func (s *nacosServices) create() {
	s.form = &serviceForm{group: firstText(strings.TrimSpace(s.group.Text()), defaultNacosGroup), metadata: "{}", threshold: "0"}
}

func (s *nacosServices) edit() {
	p, asks, service := s.console, s.asks, *s.chosen
	askNacos(p.workspace, "service", p.at.ConnectionID, s.request(&service), func(detail nacosServiceDetail, err error) {
		if s.asks != asks {
			return
		}
		if err != nil {
			s.trouble = err.Error()
			return
		}
		form := &serviceForm{editing: true, name: detail.Name, group: firstText(detail.Group, service.Group, defaultNacosGroup), metadata: objectLines(detail.Metadata), threshold: "0"}
		if detail.Threshold != nil {
			form.threshold = shortNumber(*detail.Threshold)
		}
		if !sameObject(detail.Selector, nil) {
			form.selector = objectLines(detail.Selector)
		}
		s.form = form
	})
}

// request is the service the form describes.
func (f *serviceForm) request(namespace string) (request nacosServiceRequest, err error) {
	request = nacosServiceRequest{Namespace: namespace, Name: strings.TrimSpace(f.name), Group: strings.TrimSpace(f.group)}
	threshold, err := strconv.ParseFloat(strings.TrimSpace(f.threshold), 64)
	if request.Name == "" || request.Group == "" || err != nil || !(threshold >= 0 && threshold <= 1) {
		return request, errors.New(tr("Service name and group are required; the protection threshold must be between 0 and 1."))
	}
	request.Threshold = &threshold
	if request.Metadata, err = objectIn(f.metadata, "Metadata"); err != nil {
		return request, err
	}
	// The server refuses an empty selector, because it has no type.
	if selector := strings.TrimSpace(f.selector); selector != "" && selector != "{}" {
		request.Selector, err = objectIn(selector, "Selector")
	}
	return request, err
}

func (s *nacosServices) submit() {
	p, form := s.console, s.form
	request, err := form.request(p.at.Database)
	if err != nil {
		form.failure = err.Error()
		return
	}
	title, method := "Create Nacos service", "createService"
	if form.editing {
		title, method = "Edit Nacos service", "updateService"
	}
	form.failure = ""
	p.workspace.guardNacos(p.at, title, func() {
		form.busy = true
		askNacos(p.workspace, method, p.at.ConnectionID, request, func(_ done, err error) {
			form.busy = false
			if err != nil {
				form.failure = err.Error()
				return
			}
			s.form = nil
			s.stored(request, form.editing)
		})
	})
}

// stored shows a service as it was sent, and follows until the server has it too.
func (s *nacosServices) stored(request nacosServiceRequest, editing bool) {
	p := s.console
	service := nacosService{Name: request.Name, Group: request.Group}
	var ephemeral *bool
	if editing && s.chosen != nil && s.chosen.key() == service.key() {
		service = *s.chosen
		if s.detail != nil {
			ephemeral = s.detail.Ephemeral
		}
	} else {
		s.group.SetText(request.Group)
		s.choose(service)
	}
	s.asks++ // what is being read is from before
	s.reading, s.listing = false, false
	s.detail = &nacosServiceDetail{Name: request.Name, Group: request.Group, Metadata: request.Metadata, Threshold: request.Threshold, Selector: request.Selector, Ephemeral: ephemeral}
	s.problem = ""
	s.load(1)
	followNacos(p, "service", nacosServiceRequest{Namespace: request.Namespace, Name: request.Name, Group: request.Group}, s.following(), func(detail nacosServiceDetail) bool { return request.has(&detail) },
		func(detail nacosServiceDetail, ok bool) {
			if !ok {
				s.problem = tr("The service update was submitted, but Nacos has not returned the target state. Refresh the service details to confirm.")
				return
			}
			s.detail = &detail
			s.load(1)
			s.readInstances()
		})
}

// instanceForm registers an instance, or changes the weight and the metadata of one.
type instanceForm struct {
	of       *nacosInstance // nil to register one
	ip       string
	port     string
	cluster  string
	weight   string
	metadata string
	busy     bool
	failure  string
}

func (s *nacosServices) register() {
	s.instance = &instanceForm{cluster: "DEFAULT", weight: "1", metadata: "{}"}
}

func (s *nacosServices) editInstance(i nacosInstance) {
	s.instance = &instanceForm{of: &i, weight: shortNumber(i.weight()), metadata: objectLines(i.Metadata)}
}

func weightIn(text string) (float64, bool) {
	weight, err := strconv.ParseFloat(strings.TrimSpace(text), 64)
	return weight, err == nil && weight >= 0 && !math.IsInf(weight, 0)
}

func (s *nacosServices) submitInstance() {
	form := s.instance
	form.failure = ""
	weight, ok := weightIn(form.weight)
	if form.of != nil {
		if !ok {
			form.failure = tr("Enter a finite weight greater than or equal to 0.")
			return
		}
		metadata, err := objectIn(form.metadata, "Metadata")
		if err != nil {
			form.failure = err.Error()
			return
		}
		s.instance = nil
		s.change(*form.of, nacosInstancePatch{Weight: &weight, Metadata: metadata})
		return
	}
	address := strings.TrimSpace(form.ip)
	_, err := netip.ParseAddr(address)
	port := wholeNumber(strings.TrimSpace(form.port))
	if err != nil || !ok || port < 1 || port > 65535 {
		form.failure = tr("Enter a valid IP, port, and non-negative weight.")
		return
	}
	metadata, err := objectIn(form.metadata, "Metadata")
	if err != nil {
		form.failure = err.Error()
		return
	}
	lasting := false // the client has no heartbeat to keep another kind alive
	i := nacosInstance{IP: address, Port: port, Cluster: strings.TrimSpace(form.cluster), Ephemeral: &lasting}
	ref := s.ref(&i)
	request := struct {
		nacosInstanceRef
		Weight   float64         `json:"weight"`
		Metadata json.RawMessage `json:"metadata"`
	}{ref, weight, metadata}
	request.Ephemeral = nil // the core says so itself
	p, asks := s.console, s.asks
	p.workspace.guardNacos(p.at, "Register instance", func() {
		form.busy = true
		askNacos(p.workspace, "registerInstance", p.at.ConnectionID, request, func(_ done, err error) {
			form.busy = false
			if err != nil {
				form.failure = err.Error()
				return
			}
			s.instance = nil
			if s.asks != asks {
				return
			}
			if !slices.ContainsFunc(s.instances, func(known nacosInstance) bool { return known.key() == ref.key() }) {
				online := true
				i.Enabled, i.Weight, i.Metadata = &online, &weight, metadata
				s.instances = append(s.instances, i)
			}
			s.followPresence(ref, true, "Instance registration was submitted, but Nacos has not returned the instance. Refresh to confirm.")
		})
	})
}
