package com.acme.assets.repository;

import com.acme.assets.domain.*;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.Collection;
import java.util.List;
import java.util.Optional;
import java.util.stream.Stream;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Sort;
import org.springframework.data.jpa.repository.*;
import org.springframework.data.jpa.repository.query.Procedure;
import org.springframework.data.repository.query.Param;

public interface AssetRepository extends JpaRepository<Asset, Long> {

    String BY_STATUS = "SELECT a FROM Asset a";

    /** The asset with this code. */
    Optional<Asset> findByAssetCode(String assetCode);

    /**
     * An owner's assets, deleted or not, a page at a time.
     */
    Page<Asset> findByOwnerIdAndIsDeleted(Long ownerId, boolean isDeleted, Pageable pageable);

    List<Asset> findByStatusIn(Collection<AssetStatus> statuses);

    List<Asset> findByPriceBetween(BigDecimal low, BigDecimal high);

    List<Asset> findByCreatedAtAfterAndCreatedAtBefore(LocalDateTime from, LocalDateTime to);

    List<Asset> findByPriceLessThanEqualOrPriceGreaterThan(BigDecimal cheap, BigDecimal dear);

    List<Asset> findByNameContainingIgnoreCase(String fragment);

    List<Asset> findByAssetCodeStartingWith(String prefix);

    List<Asset> findByNameEndingWithAndStatusNotIn(String suffix, List<AssetStatus> excluded);

    List<Asset> findByNameLike(String pattern);

    List<Asset> findByIsDeletedFalseAndStatusNot(AssetStatus status);

    List<Asset> findByPriceIsNullOrSerialNumberIsNotNull();

    List<Asset> findTop3ByOwnerIdOrderByCreatedAtDescIdAsc(Long ownerId);

    Optional<Asset> findFirstByOrderByCreatedAtDesc();

    List<Asset> findDistinctByLocationCityAllIgnoreCase(String city);

    long countByStatus(AssetStatus status);

    boolean existsByAssetCodeIgnoreCase(String assetCode);

    List<AssetSummary> findSummariesByStatus(AssetStatus status);

    Stream<Asset> streamByLocationCountryCode(String countryCode);

    List<Asset> searchByStatusOrderByAssetCodeAsc(AssetStatus status, Sort sort);

    // ---- what is not one table's columns ----

    List<Asset> findByOwnerNameAndStatus(String ownerName, AssetStatus status);

    List<Asset> findByTagsLabel(String label);

    List<Asset> findByCreatedAtBetweenAndOwner(LocalDateTime from, LocalDateTime to, Owner owner);

    <T> List<T> findByStatus(AssetStatus status, Class<T> type);

    Optional<Asset> findById(Long id);

    void deleteByOwnerId(Long ownerId);

    default List<Asset> live() {
        return findByIsDeletedFalseAndStatusNot(AssetStatus.RETIRED);
    }

    @Procedure("archive_assets")
    void archive(int days);

    // ---- @Query ----

    /** An owner's assets added since a time, newest first. */
    @Query(value = """
            SELECT a.*
              FROM asset a
             WHERE a.owner_id = :ownerId
               AND a.created_at >= :since -- not :this, a comment
               AND a.name <> 'a :literal'
             ORDER BY a.created_at DESC
            """, nativeQuery = true)
    List<Asset> findRecentForOwner(@Param("ownerId") Long owner, @Param("since") LocalDateTime since);

    @Query(value = "SELECT id, asset_code FROM asset " +
                   "WHERE status IN ?1 AND owner_id = ?2",
           nativeQuery = true)
    List<Object[]> codesFor(List<String> statuses, long ownerId);

    @Query("SELECT a FROM Asset a WHERE a.owner.id = :ownerId AND a.price >= :min ORDER BY a.price DESC")
    List<Asset> pricedForOwner(@Param("ownerId") Long ownerId, @Param("min") BigDecimal min);

    @Query(BY_STATUS + " WHERE a.status = :status AND (a.name LIKE :name OR a.serialNumber IS NULL)")
    Page<Asset> byStatusAndName(@Param("status") AssetStatus status, @Param("name") String name, Pageable page);

    @Query("select count(a) from Asset a where a.isDeleted = true")
    long countDeleted();

    @Query("SELECT a FROM Asset a JOIN a.tags t WHERE t.label = :label")
    List<Asset> taggedWith(@Param("label") String label);

    @Query("select a from Asset a where lower(a.name) = lower(:name)")
    List<Asset> byNameAnyCase(@Param("name") String name);

    @Query("SELECT new com.acme.assets.AssetView(a.id, a.assetCode) FROM Asset a")
    List<Object> views();

    @Modifying
    @Query("UPDATE Asset a SET a.isDeleted = true WHERE a.id = :id")
    int softDelete(@Param("id") Long id);

    @Query(value = "SELECT * FROM #{#entityName} WHERE id = ?1", nativeQuery = true)
    Asset byIdSpel(Long id);
}
