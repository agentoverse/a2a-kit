// Cities: answers questions about distances between cities. A plain command-line program: no A2A, no web server.
//
//	cities distance Prague Vienna
//	cities nearest Prague
//	cities tour Prague Vienna Berlin
//
// Exit codes: 0 answered, 1 the question cannot be answered, 2 the command was not understood.
package main

import (
	"flag"
	"fmt"
	"math"
	"os"
	"strings"
	"time"
)

const usage = `Commands: 'distance <city> <city>', 'nearest <city>', 'tour <city> <city> <city> ...' (up to 8).
Cities: Berlin, Brno, Budapest, Krakow, Munich, Prague, Vienna, Warsaw.`

type city struct {
	name     string
	lat, lon float64
}

var cities = []city{
	{"Berlin", 52.52, 13.405}, {"Brno", 49.195, 16.608}, {"Budapest", 47.498, 19.04}, {"Krakow", 50.061, 19.937},
	{"Munich", 48.137, 11.575}, {"Prague", 50.088, 14.42}, {"Vienna", 48.208, 16.373}, {"Warsaw", 52.23, 21.011},
}

func fail(code int, text string) {
	fmt.Fprintln(os.Stderr, text)
	os.Exit(code)
}

func find(name string) city {
	for _, c := range cities {
		if strings.EqualFold(c.name, name) {
			return c
		}
	}
	fail(1, fmt.Sprintf("I do not know the city %q.", name))
	panic("not reached")
}

// km is the distance in a straight line over the surface of the earth.
func km(a, b city) float64 {
	rad := math.Pi / 180
	h := math.Pow(math.Sin((b.lat-a.lat)*rad/2), 2) +
		math.Cos(a.lat*rad)*math.Cos(b.lat*rad)*math.Pow(math.Sin((b.lon-a.lon)*rad/2), 2)
	return 2 * 6371 * math.Asin(math.Sqrt(h))
}

// tour finds the shortest round trip that starts with the first city. It tries every order.
func tour(route []city, next int, best *[]city, shortest *float64) {
	if next == len(route) {
		length := km(route[len(route)-1], route[0])
		for i := 1; i < len(route); i++ {
			length += km(route[i-1], route[i])
		}
		if length < *shortest-1e-9 {
			*shortest, *best = length, append([]city(nil), route...)
		}
		return
	}
	for i := next; i < len(route); i++ {
		route[next], route[i] = route[i], route[next]
		tour(route, next+1, best, shortest)
		route[next], route[i] = route[i], route[next]
	}
}

func main() {
	miles := flag.Bool("miles", false, "print miles, not kilometres")
	pause := flag.Duration("pause", 8*time.Second, "how long 'tour' waits, in the place of a slow map service")
	flag.Usage = func() { fmt.Fprintln(os.Stderr, usage) }
	flag.Parse()
	length := func(value float64) string {
		if *miles {
			return fmt.Sprintf("%.0f miles", value/1.609344)
		}
		return fmt.Sprintf("%.0f km", value)
	}

	args := flag.Args()
	switch {
	case len(args) == 3 && args[0] == "distance":
		a, b := find(args[1]), find(args[2])
		fmt.Printf("%s to %s: %s\n", a.name, b.name, length(km(a, b)))
	case len(args) == 2 && args[0] == "nearest":
		from, best := find(args[1]), city{}
		for _, c := range cities {
			if c != from && (best.name == "" || km(from, c) < km(from, best)) {
				best = c
			}
		}
		fmt.Printf("Nearest to %s: %s, %s\n", from.name, best.name, length(km(from, best)))
	case len(args) >= 4 && len(args) <= 9 && args[0] == "tour":
		var route, best []city
		for _, name := range args[1:] {
			route = append(route, find(name))
		}
		time.Sleep(*pause)
		shortest := math.Inf(1)
		tour(route, 1, &best, &shortest)
		names := []string{}
		for _, c := range append(best, best[0]) {
			names = append(names, c.name)
		}
		fmt.Printf("Shortest tour: %s, %s\n", strings.Join(names, " - "), length(shortest))
	default:
		fail(2, usage)
	}
}
