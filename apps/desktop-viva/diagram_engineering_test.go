package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/vivaui/viva/gfx"
)

func TestTheEngineeringViewPutsColumnsAroundTheirTable(t *testing.T) {
	_, d := shopDiagramOf(t)
	d.setMode(true)
	plan := d.plan
	if len(plan.entities) != 3 || len(plan.attributes) != 5 || len(plan.diamonds) != 2 || len(plan.lines) != 5+2*2 {
		t.Fatalf("%+v", plan)
	}
	// The columns of orders are above, right of and below it, in turn.
	entity := plan.entities[0].bounds
	var around []gfx.Rect
	for _, shape := range plan.attributes {
		if strings.HasPrefix(shape.hint, "orders.") {
			around = append(around, shape.bounds)
		}
	}
	if above, right, below := around[0], around[1], around[2]; above.Y+attributeHeight+aroundEntity != entity.Y ||
		right.X != entity.X+entityWidth+aroundEntity || below.Y != entity.Y+entityHeight+aroundEntity {
		t.Fatalf("%+v around %+v", around, entity)
	}
	for _, shape := range append(plan.entities, plan.attributes...) {
		r := shape.bounds
		if r.X < engineeringMargin || r.Y < engineeringMargin || r.X+r.Width > plan.size.Width-engineeringMargin || r.Y+r.Height > plan.size.Height-engineeringMargin {
			t.Fatalf("%s at %+v of %+v", shape.label, r, plan.size)
		}
	}
	// A diamond is in the middle between its columns, and says how many rows each has.
	from, to := plan.lines[5], plan.lines[6]
	middle := gfx.Point{X: (from.to.X + to.to.X) / 2, Y: (from.to.Y + to.to.Y) / 2}
	if from.rows != "N" || to.rows != "1" || far(plan.diamonds[0].center(), middle) > 0.01 || plan.diamonds[0].label != "fk" {
		t.Fatalf("%+v %+v %+v", from, to, plan.diamonds[0])
	}
}

func far(a, b gfx.Point) float32 { return max(a.X-b.X, b.X-a.X) + max(a.Y-b.Y, b.Y-a.Y) }

func TestARelationToItsOwnTableIsBesideItInTheEngineeringView(t *testing.T) {
	w, d := shopDiagramOf(t)
	for _, column := range []string{"buyer_id", "product_id"} {
		if problem := d.setRelation(w, "", diagramRelation{From: "orders", FromColumn: column, To: "orders", ToColumn: "id", ToOne: true}); problem != "" {
			t.Fatal(problem)
		}
	}
	d.setMode(true)
	var loops []gfx.Rect
	right := float32(0)
	for _, shape := range d.plan.diamonds {
		if shape.hint == "orders -> orders" {
			loops = append(loops, shape.bounds)
		}
	}
	for _, shape := range d.plan.attributes {
		if strings.HasPrefix(shape.hint, "orders.") {
			right = max(right, shape.bounds.X+shape.bounds.Width)
		}
	}
	if len(loops) != 2 || loops[0].X != right+aroundEntity || loops[1].Y != loops[0].Y+diamondHeight+attributeDown {
		t.Fatalf("%+v beside %v", loops, right)
	}
}

func TestTheEngineeringViewIsWrittenToFiles(t *testing.T) {
	w, d := shopDiagramOf(t)
	d.setMode(true)
	svg := d.svg()
	for shape, count := range map[string]int{"<ellipse": 5, "<polygon": 2, `fill="#dbeafe"`: 3, `text-decoration="underline"`: 3, ">N</text>": 2} {
		if got := strings.Count(svg, shape); got != count {
			t.Errorf("%d of %s, not %d", got, shape, count)
		}
	}
	var file struct {
		Meta struct{ Mode string }
	}
	if err := json.Unmarshal([]byte(d.json(w, time.Now())), &file); err != nil || file.Meta.Mode != "engineering" {
		t.Fatal(file, err)
	}
	size := d.extent()
	if d.setMode(false); d.extent() == size {
		t.Fatal("the other view has the size of this one")
	}
}
