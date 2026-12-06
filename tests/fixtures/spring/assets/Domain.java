package com.acme.assets.domain;

import jakarta.persistence.*;

/* The rest of the domain, one file for the test: an embeddable, two more entities, an enum and a projection. Java
   allows one public top-level type a file; these are package-private. */

@Embeddable
class Address {
    private String city;
    private String countryCode;
}

@Entity
@Table(name = "owner")
class Owner {
    @Id
    private Long id;
    private String name;
}

@Entity
class Tag {
    @Id
    private Long id;
    private String label;
    @ManyToOne
    private Asset asset;
}

enum AssetStatus {
    ACTIVE,
    RETIRED;

    boolean live() { return this == ACTIVE; }
}

interface AssetSummary {
    Long getId();
    String getAssetCode();
}
