package main

import (
	"time"

	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/datepicker"
	"github.com/vivaui/viva/ui/timepicker"
)

// mqMoment are the fields for a day and a time of it.
type mqMoment struct {
	day    time.Time
	clock  timepicker.Value
	days   *datepicker.DatePicker
	clocks *timepicker.TimePicker
}

func newMqMoment() mqMoment {
	return mqMoment{days: datepicker.New(), clocks: timepicker.New().Seconds()}
}

// value is the moment in milliseconds. Without a time it is the start of the day.
func (m *mqMoment) value() (ms int64, ok bool) {
	if m.day.IsZero() {
		return 0, false
	}
	year, month, day := m.day.Date()
	hour, minute, second := 0, 0, 0
	if m.clock.Valid {
		hour, minute, second = m.clock.Hour, m.clock.Minute, m.clock.Second
	}
	return time.Date(year, month, day, hour, minute, second, 0, time.Local).UnixMilli(), true
}

func (m *mqMoment) set(at time.Time) {
	m.day, m.clock = at, timepicker.Value{Hour: at.Hour(), Minute: at.Minute(), Second: at.Second(), Valid: true}
}

func (m *mqMoment) empty() bool { return m.day.IsZero() }

func (m *mqMoment) clear() { m.day, m.clock = time.Time{}, timepicker.Value{} }

func (m *mqMoment) declare(label string, busy bool) {
	ui.Key(label)
	m.days.View(tr(label), &m.day).Width(132).Height(30).Disabled(busy)
	m.clocks.View(tr(label)+" · "+tr("Time"), &m.clock).Width(124).Height(30).Disabled(busy)
	if m.days.Changed() && !m.clock.Valid {
		m.clock = timepicker.Value{Valid: true}
	}
}
