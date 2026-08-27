# nightflow -- Auftrag und Entwurf

Ein Ort fuer das Design. Die Arbeit liegt ausserhalb des Exokortex, also liegt
auch die Auftragszeile hier.

    AUFTRAG:      Ein System, das aus Druck- und Durchflussmessungen bestimmt,
                  WO ein Wassernetz undicht ist -- und das sagt, wann es das
                  nicht bestimmen kann.
    KLASSE:       ABGELEITET
    PRUEFT:       node --test
    GILT:         ausstieg == 0 UND die Erhaltungssaetze gelten exakt UND die
                  veroeffentlichten Vergleichsnetze werden reproduziert
    ROT-VORHER:   gemessen, docs/rot-vorher.txt
    ENTSCHEIDET:  die Probe

---

## Das Weltproblem

**346 Millionen Kubikmeter pro Tag.** 126 Milliarden im Jahr. Rund 30 % allen
Wassers, das aufbereitet und in ein Leitungsnetz gedrueckt wird, kommt bei
niemandem an -- es versickert aus Rohren, die niemand sieht. Konservativ mit
0,31 USD/m3 bewertet sind das **39 Milliarden USD im Jahr**
(Liemberger & Wyatt, IWA Water Supply 2019).

Das Wasser ist dabei nicht das Teuerste. Es wurde gefoerdert, geklaert, gechlort
und mit Strom auf Druck gebracht, bevor es in den Boden lief. In Staedten mit
Wasserknappheit steht diese Menge neben Rationierung.

Und das Entscheidende: **das Leck ist unsichtbar.** Ein Rohr liegt zwei Meter
tief. Man findet es nicht, indem man hinsieht, sondern indem man rechnet -- aus
ein paar Druckmessern und einem Zaehler am Gebietseingang.

## Die zwei Saetze, auf denen alles steht

**Nachts verraet sich ein Netz.** Zwischen zwei und vier Uhr verbraucht fast
niemand Wasser. Was dann noch fliesst, ist zum groessten Teil Verlust. Der
*minimum night flow* ist deshalb seit Jahrzehnten die Standardmethode, um
Leckage in einem abgegrenzten Gebiet ueberhaupt zu BEZIFFERN.

**Aber er sagt nicht, WO.** Dafuer braucht es Physik: ein Leck zieht Wasser,
Wasser zieht Druck, und der Druckabfall verteilt sich ueber das Netz auf eine
Art, die von der Stelle des Lecks abhaengt. Diese Verteilung ist die Signatur.
Sie zu rechnen heisst, das Netz zu simulieren; sie umzukehren heisst, das Leck
zu orten.

## Warum das schwer ist, und was das fuer den Entwurf heisst

Die Umkehrung ist schlecht gestellt. Der Druckabfall eines Lecks von 5 l/s an
Rohr A sieht dem von Rohr B, zweihundert Meter weiter, sehr aehnlich -- und
**beide sehen aus wie ein Dienstagnachmittag, an dem mehr Leute duschen als
sonst.** Nachfrage-Unsicherheit dominiert das Problem.

Daraus folgt das Merkmal, um das dieses System gebaut ist:

> **Eine Rangliste von Leck-Kandidaten ist erst dann eine Rangliste, wenn sie
> eine plausible Nachfrage-Schwankung ueberlebt.** Kippt die Reihenfolge, wenn
> der Verbrauch um seine bekannte Streuung variiert, dann hat das Verfahren
> nichts geortet, sondern Rauschen sortiert -- und muss das sagen.

Das ist derselbe Gedanke wie in den Vorgaengerprojekten, nur in einer anderen
Physik: der Befund wird angegriffen, bevor ihn jemand sieht.

## Aufbau

Ein Rechenkern, mehrere Schichten, zwei Zugaenge (Seite und Kommandozeile),
keine Abhaengigkeiten, kein Netzzugriff.

    src/core/       lineare Algebra (duennbesetzt, LDL^T, Minimum-Degree),
                    Einheiten, Zeitreihen
    src/hydraulics/ Reibungsgesetze, Netzmodell, Global-Gradient-Loeser,
                    Zeitreihensimulation mit Behaeltern und Steuerungen,
                    druckabhaengige Nachfrage
    src/io/         EPANET-INP lesen und schreiben, SCADA-Zeitreihen
    src/leak/       Leckmodelle (Orifice, FAVAD), Einspeisung ins Netz
    src/analysis/   Nachtminimum und Wasserbilanz, Anomalieerkennung,
                    Empfindlichkeitsmatrix, Ortung, Unsicherheits-Gegenprobe,
                    Sensorplatzierung, Kalibrierung
    src/networks/   veroeffentlichte Vergleichsnetze mit bekannten Loesungen

## Woran das geprueft wird -- und warum das hier besser geht als sonst

Hydraulik hat den Vorteil, dass die Wahrheit nicht verhandelbar ist:

1. **Massenerhaltung.** An jedem Knoten muss die Summe der Zufluesse minus
   Abfluesse minus Entnahme exakt null sein. Nicht ungefaehr -- auf
   Maschinengenauigkeit.
2. **Energieerhaltung.** Um jede geschlossene Masche muss die Summe der
   Druckverluste null sein.
3. **Analytische Faelle.** Eine Leitung, zwei in Reihe, zwei parallel: die
   Loesung steht in jedem Lehrbuch und haengt nicht von meinem Code ab.
4. **Veroeffentlichte Vergleichsnetze.** Two-Loop (Alperovits & Shamir) und
   Hanoi (Fujiwara & Khang) haben publizierte Loesungen und Mindestdruecke,
   die reproduziert werden muessen.
5. **Drei Loeser.** Duennbesetzt, dicht und konjugierte Gradienten muessen
   dieselbe Antwort geben. Gemessen im Spike: Abweichung < 1e-10.

## Nicht im Auftrag

* Keine Entscheidung ueber Menschen oder Vertraege. Das System ortet Rohre.
* Keine Echtzeit-Steuerung von Ventilen. Ein Werkzeug, das rechnet, ist kein
  Werkzeug, das aufdreht.
* Kein Netzzugriff. Netzplaene sind kritische Infrastruktur; sie verlassen
  diesen Rechner nicht.
* Keine Behauptung, ein Leck gefunden zu haben, wenn nur die Rangliste kippt.
